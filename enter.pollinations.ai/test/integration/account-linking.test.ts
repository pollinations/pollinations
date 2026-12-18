import { env, SELF } from "cloudflare:test";
import {
    account as accountTable,
    rewards as rewardsTable,
    session as sessionTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { STAGING_WORKERS } from "@shared/public-urls.ts";
import { and, eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, vi } from "vitest";
import type { ClientSession } from "../../frontend/src/auth.ts";
import { sessionIdentity } from "../../frontend/src/lib/session-identity.ts";
import { createAuth } from "../../src/auth.ts";
import {
    DELETED_COLUMNS,
    HANDLED_COLUMNS,
    MOVED_COLUMNS,
} from "../../src/services/account-merge.ts";
import {
    discordConfigFromEnv,
    getPollinationsDiscordMember,
} from "../../src/services/discord.ts";
import { checkQuestsForUser } from "../../src/services/quest-checker.ts";
import { test } from "../fixtures.ts";

async function seedDiscordAccount(accountId: string): Promise<string> {
    const db = drizzle(env.DB);
    const [user] = await db.select({ id: userTable.id }).from(userTable);
    if (!user) throw new Error("Expected fixture user");
    await db.insert(accountTable).values({
        id: crypto.randomUUID(),
        accountId,
        providerId: "discord",
        userId: user.id,
    });
    return user.id;
}

async function getDiscordReward(userId: string) {
    const db = drizzle(env.DB);
    const [reward] = await db
        .select({
            questId: rewardsTable.questId,
            pollenAmount: rewardsTable.pollenAmount,
        })
        .from(rewardsTable)
        .where(
            and(
                eq(rewardsTable.userId, userId),
                eq(rewardsTable.questId, "join_discord"),
            ),
        );
    return reward ?? null;
}

async function finishOAuth(
    start: Response,
    provider: string,
    sessionCookie?: string,
): Promise<Response> {
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state");
    const stateCookie = start.headers.get("Set-Cookie");
    if (!state || !stateCookie) throw new Error("Expected OAuth state");
    const callbackUrl = new URL(
        `http://localhost:3000/api/auth/callback/${provider}`,
    );
    callbackUrl.searchParams.set("code", "test-code");
    callbackUrl.searchParams.set("state", state);
    return SELF.fetch(callbackUrl.toString(), {
        headers: {
            Accept: "text/html,application/xhtml+xml",
            Cookie: [sessionCookie, stateCookie].filter(Boolean).join("; "),
            "User-Agent": "Mozilla/5.0 (compatible; test-browser)",
        },
        redirect: "manual",
    });
}

async function signIn(
    provider: "github" | "google",
    callbackProvider: string = provider,
): Promise<Response> {
    const start = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider, callbackURL: "/" }),
        },
    );
    expect(start.status).toBe(200);
    return finishOAuth(start, callbackProvider);
}

function sessionCookieFrom(response: Response): string {
    const token = response.headers
        .get("Set-Cookie")
        ?.match(/better-auth\.session_token=([^;]+)/)?.[1];
    if (!token) throw new Error("Expected session cookie");
    return `better-auth.session_token=${token}`;
}

function postWithSession(
    sessionCookie: string,
    path: string,
    body: object,
): Promise<Response> {
    return SELF.fetch(`http://localhost:3000/api/auth${path}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Cookie: sessionCookie,
            Origin: "http://localhost:3000",
        },
        body: JSON.stringify(body),
    });
}

function startGitHubLink(sessionCookie: string): Promise<Response> {
    return postWithSession(sessionCookie, "/link-social", {
        provider: "github",
        callbackURL: "/account",
    });
}

async function providersByEmail(email: string) {
    const db = drizzle(env.DB);
    return db
        .select({ userId: userTable.id, providerId: accountTable.providerId })
        .from(userTable)
        .innerJoin(accountTable, eq(accountTable.userId, userTable.id))
        .where(eq(userTable.email, email))
        .orderBy(accountTable.providerId);
}

test("signs up with Google without a GitHub identity", async ({ mocks }) => {
    await mocks.enable("google", "tinybird");

    const callback = await signIn("google");
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/");

    const [user] = await drizzle(env.DB).select().from(userTable);
    expect(user).toMatchObject({
        email: "test@example.com",
        emailVerified: true,
        githubId: null,
        githubUsername: null,
    });
    expect(await providersByEmail("test@example.com")).toEqual([
        { userId: user?.id, providerId: "google" },
    ]);
});

test("Google opens the GitHub account with the same verified email", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("google", "tinybird");

    mocks.google.state.user.name = "Google Name";
    const callback = await signIn("google");
    expect(callback.headers.get("Location")).toBe("/");

    // The same account can have two active sessions with different providers.
    for (const [provider, cookie] of [
        ["github", `better-auth.session_token=${sessionToken}`],
        ["google", sessionCookieFrom(callback)],
    ] as const) {
        const response = await SELF.fetch(
            "http://localhost:3000/api/auth/get-session",
            {
                headers: { Cookie: cookie },
            },
        );
        const result = await response.json<ClientSession>();
        const identity = {
            signInProvider: provider,
            signInName:
                provider === "google"
                    ? "Google Name"
                    : mocks.github.state.user.name,
            signInImage:
                provider === "google"
                    ? mocks.google.state.user.picture
                    : mocks.github.state.user.avatar_url,
        };
        expect(result.session).toMatchObject(identity);
        expect(sessionIdentity(result)).toEqual(identity);
    }

    const accounts = await providersByEmail("test@example.com");
    expect(accounts.map((account) => account.providerId)).toEqual([
        "github",
        "google",
    ]);
    expect(new Set(accounts.map((account) => account.userId)).size).toBe(1);
});

async function olderGoogleSession() {
    const cookie = sessionCookieFrom(await signIn("google"));
    await drizzle(env.DB)
        .update(sessionTable)
        .set({ signInProvider: null, signInName: null, signInImage: null })
        .where(eq(sessionTable.signInProvider, "google"));

    const response = await SELF.fetch(
        "http://localhost:3000/api/auth/get-session",
        {
            headers: { Cookie: cookie },
        },
    );
    return response.json<ClientSession>();
}

test("an older Google session keeps its name and photo without GitHub", async ({
    mocks,
}) => {
    await mocks.enable("google", "tinybird");
    const result = await olderGoogleSession();
    expect(sessionIdentity(result)).toEqual({
        signInProvider: "google",
        signInName: mocks.google.state.user.name,
        signInImage: mocks.google.state.user.picture,
    });
});

test("an older Google session never borrows the linked GitHub name or photo", async ({
    mocks,
    sessionToken: _githubSession,
}) => {
    await mocks.enable("google", "tinybird");
    const result = await olderGoogleSession();
    expect(result.user.githubUsername).toBe(mocks.github.state.user.login);
    expect(sessionIdentity(result)).toEqual({
        signInProvider: "google",
        signInName: "Google",
        signInImage: null,
    });
});

test("connects a second Google login and disconnects either one", async ({
    mocks,
}) => {
    await mocks.enable("google", "tinybird");
    const cookie = sessionCookieFrom(await signIn("google"));
    const db = drizzle(env.DB);
    const [session] = await db
        .select({ signInAccountId: sessionTable.signInAccountId })
        .from(sessionTable);
    expect(session.signInAccountId).toBe("google-user-1");

    mocks.google.state.user = {
        ...mocks.google.state.user,
        sub: "google-user-2",
        email: "work@example.org",
    };
    const callback = await finishOAuth(
        await postWithSession(cookie, "/link-social", {
            provider: "google",
            callbackURL: "/account",
        }),
        "google",
        cookie,
    );
    expect(callback.headers.get("Location")).toBe("/account");
    const googles = await db
        .select({ id: accountTable.id, accountId: accountTable.accountId })
        .from(accountTable)
        .where(eq(accountTable.providerId, "google"))
        .orderBy(accountTable.accountId);
    expect(googles.map((g) => g.accountId)).toEqual([
        "google-user-1",
        "google-user-2",
    ]);

    // The other Google keeps a way in, even without GitHub.
    const unlink = await postWithSession(cookie, "/unlink-account", {
        accountId: googles[0].id,
    });
    expect(unlink.status).toBe(200);
    const last = await postWithSession(cookie, "/unlink-account", {
        accountId: googles[1].id,
    });
    expect(last.status).toBe(400);
});

test("Discord cannot be the only account left after disconnecting Google", async ({
    mocks,
}) => {
    await mocks.enable("google", "tinybird");
    const cookie = sessionCookieFrom(await signIn("google"));
    await seedDiscordAccount("discord-only");
    const [google] = await drizzle(env.DB)
        .select({ id: accountTable.id })
        .from(accountTable)
        .where(eq(accountTable.providerId, "google"));
    const response = await postWithSession(cookie, "/unlink-account", {
        accountId: google.id,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        code: "FAILED_TO_UNLINK_LAST_ACCOUNT",
    });
    expect(
        (await providersByEmail("test@example.com")).map((a) => a.providerId),
    ).toEqual(["discord", "google"]);
});

test.for(["google", "unknown"] as const)(
    "sign-in provider %s cannot disconnect Google even with GitHub linked",
    async (provider, { mocks, sessionToken: _githubSession }) => {
        await mocks.enable("google", "tinybird");
        const cookie = sessionCookieFrom(await signIn("google"));
        const db = drizzle(env.DB);
        if (provider === "unknown") {
            // Sessions issued before provider tracking have no sign-in method.
            await db
                .update(sessionTable)
                .set({ signInProvider: null })
                .where(eq(sessionTable.signInProvider, "google"));
        }
        const [google] = await db
            .select({ id: accountTable.id })
            .from(accountTable)
            .where(eq(accountTable.providerId, "google"));
        const response = await postWithSession(cookie, "/unlink-account", {
            accountId: google.id,
        });
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({
            code: "GITHUB_SESSION_REQUIRED",
        });
        expect(
            (await providersByEmail("test@example.com")).map(
                (a) => a.providerId,
            ),
        ).toEqual(["github", "google"]);
    },
);

test("a GitHub user can inspect both profiles and disconnect Google", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("google", "github", "tinybird");
    await signIn("google");
    const cookie = `better-auth.session_token=${sessionToken}`;
    const accounts = await drizzle(env.DB)
        .select({ id: accountTable.id, provider: accountTable.providerId })
        .from(accountTable);
    expect(accounts).toHaveLength(2);
    for (const account of accounts) {
        const response = await SELF.fetch(
            `http://localhost:3000/api/auth/account-info?accountId=${account.id}`,
            { headers: { Cookie: cookie } },
        );
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            account: { providerId: account.provider },
            user: {
                image:
                    account.provider === "google"
                        ? mocks.google.state.user.picture
                        : mocks.github.state.user.avatar_url,
            },
        });
    }
    const response = await postWithSession(cookie, "/unlink-account", {
        accountId: accounts.find((a) => a.provider === "google")?.id,
    });
    expect(response.status).toBe(200);
    expect(
        (await providersByEmail("test@example.com")).map((a) => a.providerId),
    ).toEqual(["github"]);
});

test("Google never links on an unverified email", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("google", "tinybird");

    // Google has not verified the address.
    mocks.google.state.user.emailVerified = false;
    const unverifiedGoogle = await signIn("google");
    expect(unverifiedGoogle.headers.get("Location")).toContain(
        "error=account_not_linked",
    );

    // Our account has not verified it.
    mocks.google.state.user.emailVerified = true;
    await drizzle(env.DB).update(userTable).set({ emailVerified: false });
    const unverifiedLocal = await signIn("google");
    expect(unverifiedLocal.headers.get("Location")).toContain(
        "error=account_not_linked",
    );

    expect(
        (await providersByEmail("test@example.com")).map(
            (account) => account.providerId,
        ),
    ).toEqual(["github"]);
});

test("connects one GitHub account to a Google account", async ({ mocks }) => {
    await mocks.enable("google", "github", "tinybird");
    mocks.google.state.user.email = "google-user@example.com";
    const sessionCookie = sessionCookieFrom(await signIn("google"));

    const callback = await finishOAuth(
        await startGitHubLink(sessionCookie),
        "github",
        sessionCookie,
    );
    expect(callback.headers.get("Location")).toBe("/account");

    const [user] = await drizzle(env.DB).select().from(userTable);
    expect(user).toMatchObject({
        email: "google-user@example.com",
        githubId: mocks.github.state.user.id,
        githubUsername: mocks.github.state.user.login,
    });

    const secondLink = await startGitHubLink(sessionCookie);
    expect(secondLink.status).toBe(400);
    await expect(secondLink.json()).resolves.toMatchObject({
        code: "GITHUB_ACCOUNT_ALREADY_CONNECTED",
    });

    const [githubAccount] = await drizzle(env.DB)
        .select({ id: accountTable.id })
        .from(accountTable)
        .where(eq(accountTable.providerId, "github"));
    const unlink = await postWithSession(sessionCookie, "/unlink-account", {
        accountId: githubAccount.id,
    });
    expect(unlink.status).toBe(400);
    await expect(unlink.json()).resolves.toMatchObject({
        code: "GITHUB_ACCOUNT_CANNOT_BE_DISCONNECTED",
    });
    expect(
        (await providersByEmail("google-user@example.com")).map(
            (account) => account.providerId,
        ),
    ).toEqual(["github", "google"]);

    // A Google signup that later connected GitHub, for conversion analysis.
    const events = mocks.tinybird.state.productEvents
        .filter((row) =>
            ["signup_completed", "link_started", "link_completed"].includes(
                String(row.event),
            ),
        )
        .map((row) => [row.event, row.provider, row.user_id]);
    expect(events).toEqual([
        ["signup_completed", "google", user?.id],
        ["link_started", "github", user?.id],
        ["link_completed", "github", user?.id],
    ]);
});

test("GitHub opens the Google account with the same verified email", async ({
    mocks,
}) => {
    await mocks.enable("google", "github", "tinybird");
    await signIn("google");
    mocks.github.state.user.name = "";

    const callback = await signIn("github");
    expect(callback.headers.get("Location")).toBe("/");
    const response = await SELF.fetch(
        "http://localhost:3000/api/auth/get-session",
        {
            headers: { Cookie: sessionCookieFrom(callback) },
        },
    );
    await expect(response.json()).resolves.toMatchObject({
        session: { signInName: mocks.github.state.user.login },
    });
    // Joining by email at sign-in is not a connect.
    expect(
        mocks.tinybird.state.productEvents.filter((row) =>
            String(row.event).startsWith("link_"),
        ),
    ).toEqual([]);

    const users = await drizzle(env.DB).select().from(userTable);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
        githubId: mocks.github.state.user.id,
        githubUsername: mocks.github.state.user.login,
    });
    expect(
        (await providersByEmail("test@example.com")).map(
            (account) => account.providerId,
        ),
    ).toEqual(["github", "google"]);
});

test("never joins a second GitHub account on sign-in", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("github", "tinybird");
    const firstGithubId = mocks.github.state.user.id;
    mocks.github.state.user.id = firstGithubId + 1;
    mocks.github.state.user.login = "second-github";

    const callback = await signIn("github");
    expect(callback.headers.get("Location")).toContain(
        "error=GITHUB_ACCOUNT_ALREADY_CONNECTED",
    );

    const [user] = await drizzle(env.DB).select().from(userTable);
    expect(user?.githubId).toBe(firstGithubId);
    expect(await providersByEmail("test@example.com")).toMatchObject([
        { providerId: "github" },
    ]);
});

test("refuses a GitHub account that belongs to another user", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("google", "github", "tinybird");
    mocks.google.state.user.email = "google-user@example.com";
    const sessionCookie = sessionCookieFrom(await signIn("google"));

    const callback = await finishOAuth(
        await postWithSession(sessionCookie, "/link-social", {
            provider: "github",
            callbackURL: "/account",
            errorCallbackURL: "/error?provider=github",
        }),
        "github",
        sessionCookie,
    );
    // The recovery screen learns which provider to offer for the switch.
    expect(callback.headers.get("Location")).toBe(
        "/error?provider=github&error=account_already_linked_to_different_user",
    );
    expect(await providersByEmail("google-user@example.com")).toMatchObject([
        { providerId: "google" },
    ]);
    await vi.waitFor(() =>
        expect(
            mocks.tinybird.state.productEvents.filter(
                (row) => row.event === "link_conflict",
            ),
        ).toMatchObject([{ provider: "github" }]),
    );
});

test("requires complete Discord configuration", () => {
    expect(
        discordConfigFromEnv({
            DISCORD_CLIENT_ID: "client-id",
            DISCORD_CLIENT_SECRET: "client-secret",
        }),
    ).toBeNull();
    expect(
        discordConfigFromEnv({
            DISCORD_CLIENT_ID: "client-id",
            DISCORD_CLIENT_SECRET: "client-secret",
            DISCORD_BOT_TOKEN: "bot-token",
        }),
    ).not.toBeNull();

    const auth = createAuth({
        ...env,
        DISCORD_BOT_TOKEN: "",
    } as unknown as Cloudflare.Env);
    expect(auth.options.socialProviders).not.toHaveProperty("discord");
});

test("checks staging access against the verified GitHub profile", () => {
    const auth = createAuth({
        ...env,
        ENVIRONMENT: "staging",
        STAGING_ALLOWED_GITHUB_IDS: "12345",
        STAGING_ALLOWED_EMAILS: "",
    } as unknown as Cloudflare.Env);
    const mapProfile = auth.options.socialProviders?.github?.mapProfileToUser;
    if (!mapProfile) throw new Error("Expected GitHub profile mapper");

    expect(
        mapProfile({ id: "12345", login: "allowed", email: null } as never),
    ).toEqual({});
    expect(() =>
        mapProfile({ id: "99999", login: "denied", email: null } as never),
    ).toThrow("staging is invite-only");
});

test("checks staging access against the Google email", () => {
    const auth = createAuth({
        ...env,
        ENVIRONMENT: "staging",
        STAGING_ALLOWED_GITHUB_IDS: "",
        STAGING_ALLOWED_EMAILS: "allowed@example.com",
    } as unknown as Cloudflare.Env);
    const mapProfile = auth.options.socialProviders?.google?.mapProfileToUser;
    if (!mapProfile) throw new Error("Expected Google profile mapper");

    expect(mapProfile({ email: "allowed@example.com" } as never)).toEqual({});
    expect(() => mapProfile({ email: "denied@example.com" } as never)).toThrow(
        "staging is invite-only",
    );
});

function isolatedAuth(emails: string) {
    return createAuth({
        ...env,
        ENVIRONMENT: "staging",
        BETTER_AUTH_URL: STAGING_WORKERS.enter,
        PREVIEW_SERVICE: "enter",
        STAGING_ALLOWED_GITHUB_IDS: "",
        STAGING_ALLOWED_EMAILS: emails,
    } as unknown as Cloudflare.Env);
}

async function isolatedSignIn(
    provider: "github" | "google",
    emails: string,
    session?: string,
    callbackEmails = emails,
) {
    const origin = STAGING_WORKERS.enter;
    const auth = isolatedAuth(emails);
    const path = session ? "link-social" : "sign-in/social";
    const start = await auth.handler(
        new Request(`${origin}/api/auth/${path}`, {
            method: "POST",
            headers: {
                Origin: origin,
                "Content-Type": "application/json",
                ...(session ? { Cookie: session } : {}),
            },
            body: JSON.stringify({
                provider,
                callbackURL: `${origin}/account`,
            }),
        }),
    );
    const { url } = (await start.json()) as { url: string };
    const params = new URL(url).searchParams;
    expect(params.get("prompt")).toBe("select_account");
    const state = params.get("state");
    const cookie = start.headers.get("set-cookie");
    if (!cookie || !state) throw new Error("Missing staging OAuth state");
    const callback = await isolatedAuth(callbackEmails).handler(
        new Request(
            `${origin}/api/auth/callback/${provider}?code=test-code&state=${state}`,
            {
                headers: {
                    Cookie: [session, cookie].filter(Boolean).join("; "),
                    Accept: "text/html",
                },
            },
        ),
    );
    return callback;
}

for (const provider of ["github", "google"] as const) {
    test(`isolated Enter accepts an invited ${provider} account without retaining provider tokens`, async ({
        mocks,
    }) => {
        await mocks.enable(provider, "tinybird");
        const response = await isolatedSignIn(provider, "test@example.com");
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(
            `${STAGING_WORKERS.enter}/account`,
        );
        expect(
            response.headers.has("set-cookie") &&
                response.headers.get("set-cookie")?.includes("session_token="),
        ).toBe(true);
        const accounts = await drizzle(env.DB)
            .select({
                access: accountTable.accessToken,
                refresh: accountTable.refreshToken,
                id: accountTable.idToken,
            })
            .from(accountTable)
            .where(eq(accountTable.providerId, provider));
        expect(accounts.length).toBeGreaterThan(0);
        for (const account of accounts)
            expect(account).toEqual({ access: null, refresh: null, id: null });
    });
}

test("isolated Enter shows both provider profiles and refreshes them without retaining tokens", async ({
    mocks,
}) => {
    await mocks.enable("github", "google", "tinybird");
    const origin = STAGING_WORKERS.enter;
    const allowed = "test@example.com,google-user@example.com";
    const session = `__Secure-${sessionCookieFrom(await isolatedSignIn("github", allowed))}`;
    const request = (path: string, body?: object, emails = allowed) =>
        isolatedAuth(emails).handler(
            new Request(`${origin}/api/auth/${path}`, {
                method: body ? "POST" : "GET",
                headers: {
                    Cookie: session,
                    Origin: origin,
                    "Content-Type": "application/json",
                },
                body: body ? JSON.stringify(body) : undefined,
            }),
        );
    mocks.google.state.user.email = "google-user@example.com";
    mocks.google.state.user.name = "Google Name";
    const withdrawn = await isolatedSignIn(
        "google",
        allowed,
        session,
        "google-user@example.com",
    );
    expect(withdrawn.headers.get("location")).toContain("/error");
    expect(
        (await providersByEmail("test@example.com")).map((a) => a.providerId),
    ).toEqual(["github"]);
    const link = await isolatedSignIn("google", allowed, session);
    expect(link.headers.get("location")).toBe(`${origin}/account`);
    // Linking Google must not change the existing GitHub session.
    const current = await request("get-session");
    expect(sessionIdentity(await current.json<ClientSession>())).toEqual({
        signInProvider: "github",
        signInName: mocks.github.state.user.name,
        signInImage: mocks.github.state.user.avatar_url,
    });
    const list = async () => {
        const response = await request("list-accounts");
        expect(response.status).toBe(200);
        return (await response.json()) as {
            id: string;
            providerId: string;
            providerProfile: {
                name: string;
                email: string;
                image: string;
                emailVerified: boolean;
                login?: string;
            };
        }[];
    };
    const accounts = await list();
    expect(accounts).toHaveLength(2);
    const google = accounts.find((a) => a.providerId === "google");
    expect(google?.providerProfile).toEqual({
        name: "Google Name",
        email: "google-user@example.com",
        image: mocks.google.state.user.picture,
        emailVerified: true,
    });
    expect(
        accounts.find((a) => a.providerId === "github")?.providerProfile,
    ).toMatchObject({
        name: mocks.github.state.user.name,
        login: mocks.github.state.user.login,
        email: "test@example.com",
        image: mocks.github.state.user.avatar_url,
        emailVerified: true,
    });
    mocks.google.state.user.name = "New Google Name";
    await isolatedSignIn("google", allowed);
    expect(
        (await list()).find((a) => a.providerId === "google")?.providerProfile
            .name,
    ).toBe("New Google Name");
    const db = drizzle(env.DB);
    const stored = await db
        .select({
            access: accountTable.accessToken,
            refresh: accountTable.refreshToken,
            id: accountTable.idToken,
        })
        .from(accountTable);
    expect(stored).toHaveLength(2);
    for (const row of stored)
        expect(row).toEqual({ access: null, refresh: null, id: null });
    const removed = "other@example.com";
    expect((await request("list-accounts", undefined, removed)).status).toBe(
        403,
    );
    expect(
        (
            await request(
                "link-social",
                { provider: "google", callbackURL: "/account" },
                removed,
            )
        ).status,
    ).toBe(403);
    const unlink = { accountId: google?.id };
    expect((await request("unlink-account", unlink, removed)).status).toBe(403);
    expect((await request("unlink-account", unlink)).status).toBe(200);
    expect((await list()).map((a) => a.providerId)).toEqual(["github"]);
    await isolatedSignIn("google", allowed, session);
    expect(
        (await list()).find((a) => a.providerId === "google")?.providerProfile
            .email,
    ).toBe("google-user@example.com");
});

test.for(["github", "google"] as const)(
    "isolated %s refuses uninvited users before issuing a session",
    async (provider, { mocks }) => {
        await mocks.enable(provider, "tinybird");
        const callback = await isolatedSignIn(provider, "other@example.com");
        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).toBe(
            "/error?error=staging_is_invite-only",
        );
        expect(callback.headers.get("set-cookie") ?? "").not.toContain(
            "session_token=",
        );
    },
);

test("the preview accepts either invite and rechecks an existing session after removal", async ({
    sessionToken,
}) => {
    const url = STAGING_WORKERS.enter;
    const readSession = (emails: string) => {
        const auth = createAuth({
            ...env,
            ENVIRONMENT: "staging",
            BETTER_AUTH_URL: url,
            STAGING_ALLOWED_GITHUB_IDS: "",
            STAGING_ALLOWED_EMAILS: emails,
        } as unknown as Cloudflare.Env);
        return auth.handler(
            new Request(`${url}/api/auth/get-session`, {
                headers: {
                    Cookie: `__Secure-better-auth.session_token=${sessionToken}`,
                },
            }),
        );
    };
    for (const invites of [
        "other@example.com, TEST@example.com ",
        "test@example.com,other@example.com",
    ]) {
        const session = await readSession(invites);
        expect(session.status).toBe(200);
        expect(
            ((await session.json()) as { user?: { email: string } } | null)
                ?.user?.email,
        ).toBe("test@example.com");
    }
    expect((await readSession("other@example.com")).status).toBe(403);
    expect((await readSession("")).status).toBe(403);
});

test("links a Discord identity to the signed-in GitHub account", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("discord");

    const linkResponse = await SELF.fetch(
        "http://localhost:3000/api/auth/link-social",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
                Origin: "http://localhost:3000",
            },
            body: JSON.stringify({
                provider: "discord",
                callbackURL: "/account",
            }),
        },
    );
    expect(linkResponse.status).toBe(200);

    const { url } = (await linkResponse.json()) as { url: string };
    const authorizationUrl = new URL(url);
    const state = authorizationUrl.searchParams.get("state");
    expect(
        authorizationUrl.searchParams.get("scope")?.split(" "),
    ).not.toContain("guilds.members.read");
    const stateCookie = linkResponse.headers.get("Set-Cookie");
    if (!state || !stateCookie) throw new Error("Expected Discord OAuth state");

    const callbackUrl = new URL(
        "http://localhost:3000/api/auth/callback/discord",
    );
    callbackUrl.searchParams.set("code", "discord-test-code");
    callbackUrl.searchParams.set("state", state);

    const callbackResponse = await SELF.fetch(callbackUrl.toString(), {
        headers: {
            Accept: "text/html,application/xhtml+xml",
            Cookie: `better-auth.session_token=${sessionToken}; ${stateCookie}`,
            "User-Agent": "Mozilla/5.0 (compatible; test-browser)",
        },
        redirect: "manual",
    });

    expect(callbackResponse.status).toBe(302);
    expect(callbackResponse.headers.get("Location")).toBe("/account");

    const db = drizzle(env.DB);
    const [user] = await db.select({ id: userTable.id }).from(userTable);
    if (!user) throw new Error("Expected fixture user");
    const discordAccount = (await db.select().from(accountTable)).find(
        (account) => account.providerId === "discord",
    );

    expect(discordAccount).toMatchObject({
        accountId: mocks.discord.state.userId,
        userId: user?.id,
    });
    expect(discordAccount?.accessToken).toBe("mock_discord_access_token");
    expect(discordAccount?.refreshToken).toBe("mock_discord_refresh_token");

    const secondLinkResponse = await SELF.fetch(
        "http://localhost:3000/api/auth/link-social",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
                Origin: "http://localhost:3000",
            },
            body: JSON.stringify({
                provider: "discord",
                callbackURL: "/account",
            }),
        },
    );
    expect(secondLinkResponse.status).toBe(400);
    await expect(secondLinkResponse.json()).resolves.toMatchObject({
        code: "DISCORD_ACCOUNT_ALREADY_CONNECTED",
    });
    const discordAccounts = await db
        .select()
        .from(accountTable)
        .where(
            and(
                eq(accountTable.userId, user.id),
                eq(accountTable.providerId, "discord"),
            ),
        );
    expect(discordAccounts).toHaveLength(1);
    const [connectedDiscordAccount] = discordAccounts;

    const accountInfoResponse = await SELF.fetch(
        `http://localhost:3000/api/auth/account-info?accountId=${connectedDiscordAccount.id}`,
        {
            headers: {
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
        },
    );
    expect(accountInfoResponse.status).toBe(200);
    await expect(accountInfoResponse.json()).resolves.toMatchObject({
        account: {
            id: connectedDiscordAccount.id,
            accountId: mocks.discord.state.userId,
            providerId: "discord",
        },
        data: { username: "discord-test-user" },
        user: { name: "Discord Test User" },
    });

    await checkQuestsForUser(env, user.id);
    expect(mocks.discord.state.membershipRequestCount).toBe(1);
    await checkQuestsForUser(env, user.id);
    expect(mocks.discord.state.membershipRequestCount).toBe(1);
    await expect(getDiscordReward(user.id)).resolves.toEqual({
        questId: "join_discord",
        pollenAmount: 1,
    });

    const unlink = await postWithSession(
        `better-auth.session_token=${sessionToken}`,
        "/unlink-account",
        { accountId: connectedDiscordAccount.id },
    );
    expect(unlink.status).toBe(200);
    const linkedAccounts = await db
        .select({ providerId: accountTable.providerId })
        .from(accountTable)
        .where(eq(accountTable.userId, user.id));
    expect(linkedAccounts).toEqual([{ providerId: "github" }]);
});

test("treats Discord error 10007 as a missing member", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("discord");
    const userId = await seedDiscordAccount(mocks.discord.state.userId);
    mocks.discord.state.membershipStatus = 404;
    mocks.discord.state.membershipErrorCode = 10007;

    await expect(getPollinationsDiscordMember(env, userId)).resolves.toBeNull();
    expect(mocks.discord.state.membershipRequestCount).toBe(1);
});

test("surfaces Discord 404 errors other than unknown member", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("discord");
    const userId = await seedDiscordAccount(mocks.discord.state.userId);
    mocks.discord.state.membershipStatus = 404;
    mocks.discord.state.membershipErrorCode = 10004;

    await expect(getPollinationsDiscordMember(env, userId)).rejects.toThrow(
        "404 code=10004",
    );
    expect(mocks.discord.state.membershipRequestCount).toBe(1);
});

test("surfaces Discord membership rate limits", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("discord");
    const userId = await seedDiscordAccount(mocks.discord.state.userId);
    mocks.discord.state.membershipStatus = 429;

    await expect(getPollinationsDiscordMember(env, userId)).rejects.toThrow(
        "Discord membership lookup is rate limited",
    );
    expect(mocks.discord.state.membershipRequestCount).toBe(1);
});

test("pays Discord quests once per Discord account", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("discord");
    const discordId = mocks.discord.state.userId;
    const firstUserId = await seedDiscordAccount(discordId);
    // Arcane's "Level 20+" role and Discord's Server Booster role.
    mocks.discord.state.memberRoles = [
        "1365603135858409482",
        "1110978276433866842",
    ];

    await checkQuestsForUser(env, firstUserId);

    // Move the same Discord account to a second Pollinations account.
    const db = drizzle(env.DB);
    const secondUserId = "discord-relink-user";
    await db.delete(accountTable).where(eq(accountTable.userId, firstUserId));
    await db.insert(userTable).values({
        id: secondUserId,
        name: "Discord Relink User",
        email: "discord-relink-user@example.com",
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        githubId: 424242,
        githubUsername: "discord-relink-user",
    });
    await db.insert(accountTable).values({
        id: crypto.randomUUID(),
        accountId: discordId,
        providerId: "discord",
        userId: secondUserId,
    });

    await checkQuestsForUser(env, secondUserId);

    const discordRewards = (userId: string) =>
        db
            .select({
                questId: rewardsTable.questId,
                pollenAmount: rewardsTable.pollenAmount,
            })
            .from(rewardsTable)
            .where(
                and(
                    eq(rewardsTable.userId, userId),
                    like(rewardsTable.questId, "%discord%"),
                ),
            )
            .orderBy(rewardsTable.questId);
    expect(await discordRewards(firstUserId)).toEqual([
        { questId: "discord_level_10", pollenAmount: 2 },
        { questId: "discord_level_20", pollenAmount: 5 },
        { questId: "join_discord", pollenAmount: 1 },
    ]);
    expect(await discordRewards(secondUserId)).toEqual([]);
});

test("rejects Discord as a standalone sign-in provider", async () => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "discord" }),
        },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        message:
            "Discord can only be connected to an existing Pollinations account.",
    });
});

test("a sign-in state never completes a Discord callback", async ({
    mocks,
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("github", "discord", "tinybird");
    // Someone else's Discord account claims the address, unverified.
    mocks.discord.state.email = "test@example.com";

    // A GitHub sign-in state replayed with a Discord code.
    const implicitLink = await signIn("github", "discord");
    expect(() => sessionCookieFrom(implicitLink)).toThrow();
    expect(
        (await providersByEmail("test@example.com")).map(
            (account) => account.providerId,
        ),
    ).toEqual(["github"]);

    // An already connected Discord account does not sign in either.
    await seedDiscordAccount(mocks.discord.state.userId);
    const connected = await signIn("github", "discord");
    expect(() => sessionCookieFrom(connected)).toThrow();
});

function mergeRequest(
    cookies: string[],
    method: "GET" | "POST" = "GET",
    path = "",
): Promise<Response> {
    return SELF.fetch(`http://localhost:3000/api/account-merge${path}`, {
        method,
        headers: {
            Cookie: cookies.join("; "),
            Origin: "http://localhost:3000",
        },
    });
}

function mergeTicketFrom(response: Response): string {
    const ticket = response.headers
        .get("Set-Cookie")
        ?.match(/account_merge=([^;]+)/)?.[1];
    if (!ticket) throw new Error("Expected merge ticket");
    return `account_merge=${ticket}`;
}

/** A personal GitHub account and a newer work Google account. */
async function twoAccounts(mocks: {
    google: { state: { user: { sub: string; email: string } } };
}) {
    const db = drizzle(env.DB);
    const personal = sessionCookieFrom(await signIn("github"));
    mocks.google.state.user = {
        ...mocks.google.state.user,
        sub: "google-work",
        email: "work@example.org",
    };
    const work = sessionCookieFrom(await signIn("google"));
    const users = await db.select().from(userTable).orderBy(userTable.email);
    const [older, newer] = [
        users.find((u) => u.githubId != null),
        users.find((u) => u.email === "work@example.org"),
    ];
    if (!older || !newer) throw new Error("Expected two accounts");
    await db
        .update(userTable)
        .set({
            createdAt: new Date("2025-09-26"),
            tierBalance: 3,
            packBalance: 10,
        })
        .where(eq(userTable.id, older.id));
    await db
        .update(userTable)
        .set({ tierBalance: 2, packBalance: 5 })
        .where(eq(userTable.id, newer.id));
    return { db, personal, work, older, newer };
}

test("merges a newer work account into the older account", async ({
    mocks,
}) => {
    await mocks.enable("github", "google", "tinybird");
    const { db, work, older, newer } = await twoAccounts(mocks);
    await db.insert(rewardsTable).values([
        {
            id: "r-old",
            idempotencyKey: "r-old",
            title: "Quest",
            url: "https://pollinations.ai",
            balanceBucket: "tier",
            userId: older.id,
            questId: "q1",
            pollenAmount: 1,
        },
        {
            id: "r-dup",
            idempotencyKey: "r-dup",
            title: "Quest",
            url: "https://pollinations.ai",
            balanceBucket: "tier",
            userId: newer.id,
            questId: "q1",
            pollenAmount: 1,
        },
        {
            id: "r-new",
            idempotencyKey: "r-new",
            title: "Quest",
            url: "https://pollinations.ai",
            balanceBucket: "tier",
            userId: newer.id,
            questId: "q2",
            pollenAmount: 1,
        },
    ]);

    // Signed in to the work account, the user starts the merge.
    const start = await mergeRequest([work], "POST", "/start");
    expect(start.status).toBe(200);
    const ticket = mergeTicketFrom(start);

    // Then signs in to the personal account in the same browser.
    const personal = sessionCookieFrom(await signIn("github"));
    const preview = await mergeRequest([personal, ticket]);
    const { plan } = (await preview.json()) as {
        plan: {
            survivor: { id: string };
            absorbed: { id: string };
            blockers: string[];
        };
    };
    expect(plan.survivor.id).toBe(older.id);
    expect(plan.absorbed.id).toBe(newer.id);
    expect(plan.blockers).toEqual([]);

    const confirm = await mergeRequest([personal, ticket], "POST", "/confirm");
    expect(confirm.status).toBe(200);

    const [survivor] = await db
        .select()
        .from(userTable)
        .where(eq(userTable.id, older.id));
    expect(survivor.tierBalance).toBe(5);
    expect(survivor.packBalance).toBe(15);
    const [archived] = await db
        .select()
        .from(userTable)
        .where(eq(userTable.id, newer.id));
    expect(archived).toMatchObject({
        mergedIntoUserId: older.id,
        tierBalance: 0,
        packBalance: 0,
    });
    const logins = await db
        .select({ providerId: accountTable.providerId })
        .from(accountTable)
        .where(eq(accountTable.userId, older.id));
    expect(logins.map((l) => l.providerId).sort()).toEqual([
        "github",
        "google",
    ]);
    // The work account's own sessions end; the claimed-twice quest does not move.
    expect(
        await db
            .select()
            .from(sessionTable)
            .where(eq(sessionTable.userId, newer.id)),
    ).toEqual([]);
    const moved = await db
        .select({ id: rewardsTable.id })
        .from(rewardsTable)
        .where(eq(rewardsTable.userId, older.id));
    expect(moved.map((r) => r.id).sort()).toEqual(["r-new", "r-old"]);

    // Work Google now signs in to the merged account.
    const again = sessionCookieFrom(await signIn("google"));
    const [session] = await db
        .select({ userId: sessionTable.userId })
        .from(sessionTable)
        .where(eq(sessionTable.token, again.split("=")[1].split(".")[0]));
    expect(session.userId).toBe(older.id);

    // A repeated confirm changes nothing.
    const repeat = await mergeRequest([personal, ticket], "POST", "/confirm");
    expect(repeat.status).toBe(403);
    const [after] = await db
        .select({ tierBalance: userTable.tierBalance })
        .from(userTable)
        .where(eq(userTable.id, older.id));
    expect(after.tierBalance).toBe(5);
});

test("a merge needs a recent sign-in to both accounts", async ({ mocks }) => {
    await mocks.enable("github", "google", "tinybird");
    const { db, work, personal, newer } = await twoAccounts(mocks);
    await db
        .update(sessionTable)
        .set({ createdAt: new Date(Date.now() - 11 * 60 * 1000) })
        .where(eq(sessionTable.userId, newer.id));
    expect((await mergeRequest([work], "POST", "/start")).status).toBe(403);

    // Without a ticket from the other account there is nothing to confirm.
    const confirm = await mergeRequest([personal], "POST", "/confirm");
    expect(confirm.status).toBe(403);
});

test("an API key cannot merge accounts", async ({ apiKey }) => {
    const response = await SELF.fetch(
        "http://localhost:3000/api/account-merge/start",
        { method: "POST", headers: { Authorization: `Bearer ${apiKey}` } },
    );
    expect(response.status).toBe(401);
});

test("two GitHub accounts go to support instead of merging", async ({
    mocks,
}) => {
    await mocks.enable("github", "google", "tinybird");
    const { db, work, personal, newer } = await twoAccounts(mocks);
    await db
        .update(userTable)
        .set({ githubId: 999, githubUsername: "other" })
        .where(eq(userTable.id, newer.id));
    const ticket = mergeTicketFrom(
        await mergeRequest([work], "POST", "/start"),
    );
    const confirm = await mergeRequest([personal, ticket], "POST", "/confirm");
    expect(confirm.status).toBe(409);
    const [unchanged] = await db
        .select({ mergedIntoUserId: userTable.mergedIntoUserId })
        .from(userTable)
        .where(eq(userTable.id, newer.id));
    expect(unchanged.mergedIntoUserId).toBeNull();
});

test("a merge covers every column that names a user", async () => {
    const { results: tables } = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' AND name != 'd1_migrations'",
    ).all<{ name: string }>();
    const named: string[] = [];
    for (const { name } of tables) {
        const [{ results: columns }, { results: keys }] = await Promise.all([
            env.DB.prepare(`PRAGMA table_info("${name}")`).all<{
                name: string;
            }>(),
            env.DB.prepare(`PRAGMA foreign_key_list("${name}")`).all<{
                table: string;
                from: string;
            }>(),
        ]);
        // Foreign keys to user, and user id columns without one.
        for (const key of keys)
            if (key.table === "user") named.push(`${name}.${key.from}`);
        for (const column of columns)
            if (
                (column.name.endsWith("user_id") ||
                    column.name === "reference_id") &&
                column.name !== "merged_into_user_id"
            )
                named.push(`${name}.${column.name}`);
    }
    const covered = new Set(
        [...MOVED_COLUMNS, ...DELETED_COLUMNS, ...HANDLED_COLUMNS].map(
            ([table, column]) => `${table}.${column}`,
        ),
    );
    expect(named.length).toBeGreaterThan(20);
    expect(named.filter((column) => !covered.has(column))).toEqual([]);
});
