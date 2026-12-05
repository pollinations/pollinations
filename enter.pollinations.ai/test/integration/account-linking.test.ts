import { createExecutionContext, env, SELF } from "cloudflare:test";
import {
    account as accountTable,
    rewards as rewardsTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { and, eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect } from "vitest";
import { createAuth } from "../../src/auth.ts";
import worker from "../../src/index.ts";
import {
    discordConfigFromEnv,
    getPollinationsDiscordMember,
} from "../../src/services/discord.ts";
import { checkQuestsForUser } from "../../src/services/quest-checker.ts";
import {
    enrollAuthenticator,
    responseCookies,
    signInWithGithub,
    test,
} from "../fixtures.ts";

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

async function signIn(provider: "github" | "google"): Promise<Response> {
    const start = await SELF.fetch(
        "http://localhost:3000/api/auth/sign-in/social",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider, callbackURL: "/" }),
        },
    );
    expect(start.status).toBe(200);
    return finishOAuth(start, provider);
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
    sessionToken: _sessionToken,
}) => {
    await mocks.enable("google", "tinybird");

    const callback = await signIn("google");
    expect(callback.headers.get("Location")).toBe("/");

    const accounts = await providersByEmail("test@example.com");
    expect(accounts.map((account) => account.providerId)).toEqual([
        "github",
        "google",
    ]);
    expect(new Set(accounts.map((account) => account.userId)).size).toBe(1);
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

    const secondGoogle = await postWithSession(sessionCookie, "/link-social", {
        provider: "google",
        callbackURL: "/account",
    });
    expect(secondGoogle.status).toBe(400);
    await expect(secondGoogle.json()).resolves.toMatchObject({
        code: "GOOGLE_ACCOUNT_ALREADY_CONNECTED",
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

    const callback = await signIn("github");
    expect(callback.headers.get("Location")).toBe("/");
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
        await startGitHubLink(sessionCookie),
        "github",
        sessionCookie,
    );
    expect(callback.headers.get("Location")).toContain(
        "error=account_already_linked_to_different_user",
    );
    expect(await providersByEmail("google-user@example.com")).toMatchObject([
        { providerId: "google" },
    ]);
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

test("an enrolled account must complete a second factor after either social login", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("github", "google", "tinybird");
    const completedSignIns = () =>
        mocks.tinybird.state.productEvents.filter(
            (row) => row.event === "sign_in_completed",
        ).length;
    const before = completedSignIns();
    const { nextCode, backupCodes } = await enrollAuthenticator(sessionToken);
    let verifiedCookie = "";
    for (const provider of ["github", "google"] as const) {
        const callback = await signIn(provider);
        const destination = new URL(
            callback.headers.get("Location") || "",
            "http://localhost:3000",
        );
        expect(destination.pathname).toBe("/two-factor");
        const cookie = responseCookies(callback);
        const pending = await SELF.fetch(
            "http://localhost:3000/api/auth/get-session",
            {
                headers: { Cookie: cookie },
            },
        );
        expect(await pending.json()).toBeNull();
        const invalid = await postWithSession(
            cookie,
            "/two-factor/verify-totp",
            { code: "invalid" },
        );
        expect(invalid.ok).toBe(false);
        const verified =
            provider === "github"
                ? await postWithSession(cookie, "/two-factor/verify-totp", {
                      code: nextCode,
                  })
                : await postWithSession(
                      cookie,
                      "/two-factor/verify-backup-code",
                      { code: backupCodes[0] },
                  );
        expect(verified.status).toBe(200);
        verifiedCookie = sessionCookieFrom(verified);
        const session = await SELF.fetch(
            "http://localhost:3000/api/auth/get-session",
            {
                headers: { Cookie: verifiedCookie },
            },
        );
        expect(await session.json()).toMatchObject({
            user: { email: "test@example.com", twoFactorEnabled: true },
        });
    }
    const challenge = await signIn("google");
    const replay = await postWithSession(
        responseCookies(challenge),
        "/two-factor/verify-backup-code",
        { code: backupCodes[0] },
    );
    expect(replay.ok).toBe(false);
    const denied = await postWithSession(
        verifiedCookie,
        "/two-factor/disable",
        {},
    );
    expect(denied.ok).toBe(false);
    const disable = await SELF.fetch(
        "http://localhost:3000/api/auth/two-factor/disable",
        {
            method: "POST",
            headers: {
                Cookie: verifiedCookie,
                Origin: "http://localhost:3000",
                "Content-Type": "application/json",
                "X-Pollinations-Factor-Method": "backup",
                "X-Pollinations-Factor-Code": backupCodes[1],
            },
            body: "{}",
        },
    );
    expect(disable.status).toBe(200);
    const ordinary = await signIn("google");
    expect(ordinary.headers.get("Location")).toBe("/");
    expect(sessionCookieFrom(ordinary)).toBeTruthy();
    // Three sign-ins finished. Setting up and turning off 2FA replace the
    // session too, but are not sign-ins.
    expect(completedSignIns() - before).toBe(3);
});

test("only one of two independent sign-in challenges can accept the same authenticator code", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("github", "tinybird");
    const { nextCode } = await enrollAuthenticator(sessionToken);
    const first = responseCookies(await signIn("github"));
    const second = responseCookies(await signIn("github"));
    expect(first).not.toBe(second);

    const results = await Promise.all(
        [first, second].map((cookie) =>
            postWithSession(cookie, "/two-factor/verify-totp", {
                code: nextCode,
            }),
        ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    for (const result of results) {
        if (result.ok) expect(sessionCookieFrom(result)).toBeTruthy();
        else {
            expect(responseCookies(result)).not.toContain(
                "better-auth.session_token=",
            );
            const { code } = await result.json<{ code: string }>();
            expect(["INVALID_CODE", "INVALID_TWO_FACTOR_COOKIE"]).toContain(
                code,
            );
        }
    }
});

test("rate limiting one challenge leaves another user's sign-in available on the same IP", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("github", "tinybird");
    const alice = await enrollAuthenticator(sessionToken);
    const aliceCookie = responseCookies(await signIn("github"));
    Object.assign(mocks.github.state.user, {
        id: 54321,
        login: "second-user",
        email: "second@example.com",
    });
    const bob = await enrollAuthenticator(await signInWithGithub());
    const bobCookie = responseCookies(await signIn("github"));

    // One admission per key makes both the bucket boundary and its isolation observable.
    const seen = new Set<string>();
    const limiter = {
        limit: async ({ key }: { key: string }) => {
            const success = !seen.has(key);
            seen.add(key);
            return { success };
        },
    };
    const verify = (cookie: string, code: string) =>
        worker.fetch(
            new Request(
                "http://localhost:3000/api/auth/two-factor/verify-totp",
                {
                    method: "POST",
                    headers: {
                        Cookie: cookie,
                        "CF-Connecting-IP": "192.0.2.1",
                        "Content-Type": "application/json",
                        Origin: "http://localhost:3000",
                    },
                    body: JSON.stringify({ code }),
                },
            ),
            {
                ...env,
                ACTION_RATE_LIMITER: limiter,
                PUBLIC_ROUTE_RATE_LIMITER: limiter,
            },
            createExecutionContext(),
        );
    expect((await verify("", "invalid")).status).toBe(401);
    expect(seen.size).toBe(0);
    expect((await verify(aliceCookie, "invalid")).status).toBe(401);
    const limited = await verify(aliceCookie, alice.nextCode);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    const verified = await verify(bobCookie, bob.nextCode);
    expect(verified.status).toBe(200);
    const session = await SELF.fetch(
        "http://localhost:3000/api/auth/get-session",
        {
            headers: { Cookie: sessionCookieFrom(verified) },
        },
    );
    expect(await session.json()).toMatchObject({
        user: { email: "second@example.com" },
    });
});

test("an enrolled session cannot consume a code through standalone verification", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("github", "tinybird");
    const { sessionCookie, nextCode, backupCodes } =
        await enrollAuthenticator(sessionToken);
    for (const [path, code] of [
        ["/two-factor/verify-totp", nextCode],
        ["/two-factor/verify-backup-code", backupCodes[0]],
    ] as const) {
        expect(
            (await postWithSession(sessionCookie, path, { code })).status,
        ).toBe(403);
        const challenge = responseCookies(await signIn("github"));
        expect((await postWithSession(challenge, path, { code })).status).toBe(
            200,
        );
    }
});

test("reusing an enrollment code counts as a failed sign-in and keeps the challenge available", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("github", "tinybird");
    const { enrollmentCode, nextCode } =
        await enrollAuthenticator(sessionToken);
    const cookie = responseCookies(await signIn("github"));
    const verify = (code: string) =>
        postWithSession(cookie, "/two-factor/verify-totp", { code });
    expect((await verify("invalid")).status).toBe(401);
    expect((await verify(enrollmentCode)).status).toBe(401);
    expect(
        await env.DB.prepare(
            "SELECT failed_verification_count FROM two_factor",
        ).first("failed_verification_count"),
    ).toBe(2);
    expect((await verify(nextCode)).status).toBe(200);
});

test("an exhausted challenge leaves the current authenticator code available for a fresh sign-in", async ({
    mocks,
    sessionToken,
}) => {
    await mocks.enable("github", "tinybird");
    const { nextCode } = await enrollAuthenticator(sessionToken);
    const cookie = responseCookies(await signIn("github"));
    const verify = (cookie: string, code: string) =>
        postWithSession(cookie, "/two-factor/verify-totp", { code });
    for (let i = 0; i < 5; i++)
        expect((await verify(cookie, "invalid")).status).toBe(401);
    const exhausted = await verify(cookie, nextCode);
    expect(exhausted.status).toBe(400);
    expect(await exhausted.json()).toMatchObject({
        code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
    });
    const verified = await verify(
        responseCookies(await signIn("github")),
        nextCode,
    );
    expect(verified.status).toBe(200);
    expect(sessionCookieFrom(verified)).toBeTruthy();
});

test("a recovery-code storage failure does not count towards the turn-off lockout", async ({
    sessionToken,
}) => {
    const { sessionCookie, backupCodes } =
        await enrollAuthenticator(sessionToken);
    await env.DB.prepare(
        "UPDATE two_factor SET backup_codes = 'unreadable', failed_verification_count = 9",
    ).run();
    const response = await SELF.fetch(
        "http://localhost:3000/api/auth/two-factor/disable",
        {
            method: "POST",
            headers: {
                Cookie: sessionCookie,
                Origin: "http://localhost:3000",
                "Content-Type": "application/json",
                "X-Pollinations-Factor-Method": "backup",
                "X-Pollinations-Factor-Code": backupCodes[0],
            },
            body: "{}",
        },
    );
    expect(response.status).toBe(500);
    expect(
        await env.DB.prepare(
            "SELECT failed_verification_count, locked_until FROM two_factor",
        ).first(),
    ).toEqual({ failed_verification_count: 9, locked_until: null });
});

test("2FA setup requires a fresh session before issuing the authenticator secret", async ({
    sessionToken,
    mocks,
}) => {
    await env.DB.prepare(
        "UPDATE session SET created_at = unixepoch() - 172800",
    ).run();
    const stale = await postWithSession(
        `better-auth.session_token=${sessionToken}`,
        "/two-factor/enable",
        {},
    );
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
    expect(
        await env.DB.prepare("SELECT id FROM two_factor LIMIT 1").first(),
    ).toBeNull();

    await mocks.enable("github", "tinybird");
    const freshCookie = sessionCookieFrom(await signIn("github"));
    const setup = await postWithSession(freshCookie, "/two-factor/enable", {});
    expect(setup.status).toBe(200);
});

test("turning off 2FA locks after repeated wrong codes", async ({
    sessionToken,
}) => {
    const { enrollmentCode, nextCode, sessionCookie } =
        await enrollAuthenticator(sessionToken);
    const disable = (code: string) =>
        SELF.fetch("http://localhost:3000/api/auth/two-factor/disable", {
            method: "POST",
            headers: {
                Cookie: sessionCookie,
                Origin: "http://localhost:3000",
                "Content-Type": "application/json",
                "X-Pollinations-Factor-Code": code,
            },
            body: "{}",
        });
    expect((await disable(enrollmentCode)).status).toBe(401);
    for (let attempt = 1; attempt < 10; attempt++)
        expect((await disable("invalid")).status).toBe(401);
    // The right code no longer helps once the limit is reached.
    expect((await disable(nextCode)).status).toBe(429);
    await env.DB.prepare(
        "UPDATE two_factor SET locked_until = unixepoch() - 1",
    ).run();
    expect((await disable("invalid")).status).toBe(401);
    expect((await disable(nextCode)).status).toBe(200);
});
