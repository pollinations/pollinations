import { env, SELF } from "cloudflare:test";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import * as schema from "@shared/db/better-auth.ts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, vi } from "vitest";
import { stagingRequest } from "../../operations/infrastructure/staging/worker.ts";
import { oauthSignInCallback } from "../frontend/src/lib/oauth-sign-in.ts";
import {
    confirmDashboardAccount,
    signInWithProvider,
    test,
} from "./fixtures.ts";

const BASE = "http://localhost:3000";
const CLIENT_ID = "pk_vVa38CFt1R1gGScW";
const REDIRECT_URI = "https://observability.pollinations.ai/auth/callback";
const VERIFIER = "test-verifier-that-is-at-least-forty-three-characters";

function base64Url(bytes: Uint8Array) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary)
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
}

async function challenge() {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(VERIFIER),
    );
    return base64Url(new Uint8Array(digest));
}

async function authorize(
    sessionToken?: string,
    redirectUri = REDIRECT_URI,
    clientId = CLIENT_ID,
) {
    const url = new URL(`${BASE}/api/auth/oauth2/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", "openid profile email");
    url.searchParams.set("state", "test-state");
    url.searchParams.set("code_challenge", await challenge());
    url.searchParams.set("code_challenge_method", "S256");
    return SELF.fetch(url, {
        headers: {
            Accept: "text/html",
            ...(sessionToken && {
                Cookie: `better-auth.session_token=${sessionToken}`,
            }),
        },
        redirect: "manual",
    });
}

async function completeFlow(sessionToken: string) {
    const authorization = await authorize(sessionToken);
    const callback = await confirmDashboardAccount(
        authorization,
        `better-auth.session_token=${sessionToken}`,
    );
    const code = callback.searchParams.get("code");
    if (!code) throw new Error("Expected authorization code");

    const tokenResponse = await exchangeCode(code);
    const token = (await tokenResponse.json()) as {
        access_token: string;
        expires_in: number;
        scope: string;
    };
    const userinfo = await SELF.fetch(`${BASE}/api/auth/oauth2/userinfo`, {
        headers: { Authorization: `Bearer ${token.access_token}` },
    });

    return {
        authorization,
        callback,
        tokenResponse,
        token,
        userinfo,
        profile: (await userinfo.json()) as Record<string, unknown>,
    };
}

function exchangeCode(code: string, verifier = VERIFIER) {
    return SELF.fetch(`${BASE}/api/auth/oauth2/token`, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: CLIENT_ID,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
            // Grafana's InParams auth style sends an empty public-client secret.
            client_secret: "",
        }),
    });
}

describe("Better Auth OAuth Provider", () => {
    test("rejects a wrong PKCE verifier", async ({
        googleSessionToken: sessionToken,
    }) => {
        const response = await authorize(sessionToken);
        const callback = await confirmDashboardAccount(
            response,
            `better-auth.session_token=${sessionToken}`,
        );
        const code = callback.searchParams.get("code") || "";
        expect(code).toBeTruthy();
        const tokenResponse = await exchangeCode(code, "x".repeat(43));
        expect(tokenResponse.status).toBe(400);
        expect(await tokenResponse.json()).toMatchObject({
            error: "invalid_grant",
        });
    });

    test("does not exchange the same code twice", async ({
        googleSessionToken: sessionToken,
    }) => {
        const { callback } = await completeFlow(sessionToken);
        const replay = await exchangeCode(
            callback.searchParams.get("code") || "",
        );
        expect(replay.ok).toBe(false);
        expect(await replay.json()).not.toHaveProperty("access_token");
    });

    test.for([
        ["register", 403],
        ["create-client", 401],
    ] as const)(
        "rejects client creation through %s",
        async ([path, status], { sessionToken }) => {
            const response = await SELF.fetch(
                `${BASE}/api/auth/oauth2/${path}`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Cookie: `better-auth.session_token=${sessionToken}`,
                        Origin: BASE,
                    },
                    body: JSON.stringify({
                        client_name: "Unregistered dashboard",
                        redirect_uris: [
                            "https://untrusted.pollinations.ai/callback",
                        ],
                        token_endpoint_auth_method: "none",
                        ...(path === "create-client" && { skip_consent: true }),
                    }),
                },
            );
            expect(response.status).toBe(status);
        },
    );

    test("continues the standard flow through sign-in", async () => {
        const response = await authorize();
        expect(response.status).toBe(302);

        const location = new URL(response.headers.get("Location") || "", BASE);
        expect(location.pathname).toBe("/app/sign-in");
        expect(location.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
        expect(location.searchParams.get("code_challenge")).toBe(
            await challenge(),
        );
        expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
        expect(location.searchParams.get("sig")).toBeTruthy();
    });

    test("returns the admin role through UserInfo", async ({
        googleSessionToken: sessionToken,
    }) => {
        const db = drizzle(env.DB, { schema });
        const current = await SELF.fetch(`${BASE}/api/auth/get-session`, {
            headers: { Cookie: `better-auth.session_token=${sessionToken}` },
        });
        const { user } = (await current.json()) as {
            user: { id: string; email: string };
        };
        expect(user.email).toBe("test@example.com");
        await db
            .update(schema.user)
            .set({ role: "admin" })
            .where(
                and(
                    eq(schema.user.id, user.id),
                    eq(schema.user.email, "test@example.com"),
                ),
            );

        const {
            authorization,
            callback,
            tokenResponse,
            token,
            userinfo,
            profile,
        } = await completeFlow(sessionToken);
        expect(authorization.status).toBe(302);
        expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
        expect(callback.searchParams.get("state")).toBe("test-state");
        expect(tokenResponse.status).toBe(200);
        expect(token.access_token).toBeTruthy();
        expect(token.expires_in).toBe(43_200);
        expect(token.scope).toBe("openid profile email");
        expect(userinfo.status).toBe(200);
        expect(profile).toMatchObject({
            email: expect.any(String),
            role: "admin",
            sub: expect.any(String),
        });
    });

    test("a linked Google account cannot elevate a GitHub session, even on direct continuation", async ({
        sessionToken,
        mocks,
    }) => {
        await mocks.enable("google", "tinybird");
        const google = await signInWithProvider("google");
        const db = drizzle(env.DB);
        await db
            .update(schema.user)
            .set({ role: "admin" })
            .where(eq(schema.user.email, "test@example.com"));
        expect((await completeFlow(google)).profile.role).toBe("admin");
        const Cookie = `better-auth.session_token=${sessionToken}`;
        const update = await SELF.fetch(`${BASE}/api/auth/update-session`, {
            method: "POST",
            headers: {
                Cookie,
                Origin: BASE,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ googleVerified: true }),
        });
        expect(update.ok).toBe(false);
        for (const request of [
            await authorize(sessionToken),
            await authorize(
                sessionToken,
                `${stagingOrigin}/auth/callback`,
                "pk_internal_staging",
            ),
        ]) {
            const redirect = await confirmDashboardAccount(request, Cookie);
            expect(redirect.origin + redirect.pathname).toBe(
                `${BASE}/app/sign-in`,
            );
            expect(redirect.searchParams.has("code")).toBe(false);
        }
    });

    test.for(["unverified", "different email"])(
        "Google sign-in with %s cannot open internal apps",
        async (reason, { googleSessionToken: _google, mocks }) => {
            await mocks.enable("google", "tinybird");
            if (reason === "unverified")
                mocks.google.state.user.emailVerified = false;
            else mocks.google.state.user.email = "other@example.com";
            const login = await signInWithProvider("google");
            const redirect = await confirmDashboardAccount(
                await authorize(login),
                `better-auth.session_token=${login}`,
            );
            expect(redirect.pathname).toBe("/app/sign-in");
            expect(redirect.searchParams.has("code")).toBe(false);
        },
    );

    test("an old dashboard token loses privileges when its issuing session lacks Google proof", async ({
        googleSessionToken,
    }) => {
        const db = drizzle(env.DB);
        await db
            .update(schema.user)
            .set({ role: "admin" })
            .where(eq(schema.user.email, "test@example.com"));
        const { token, profile } = await completeFlow(googleSessionToken);
        expect(profile.role).toBe("admin");
        await db.update(schema.session).set({ googleVerified: false });
        const info = await SELF.fetch(`${BASE}/api/auth/oauth2/userinfo`, {
            headers: { Authorization: `Bearer ${token.access_token}` },
        });
        expect(await info.json()).toMatchObject({ role: "user" });
    });

    test("authenticates non-admins with a user role", async ({
        googleSessionToken: sessionToken,
    }) => {
        const { authorization, tokenResponse, userinfo, profile } =
            await completeFlow(sessionToken);

        expect(authorization.status).toBe(302);
        expect(tokenResponse.status).toBe(200);
        expect(userinfo.status).toBe(200);
        expect(profile).toMatchObject({ role: "user" });
    });
});

const stagingOrigin = "https://pollinations.dev";
const enterOrigin = "https://enter.pollinations.dev";
function gate(path: string, init?: RequestInit) {
    return stagingRequest(
        new Request(new URL(path, stagingOrigin), init),
        {
            baseUrl: BASE,
            sessionSecret: "test-session-secret-at-least-32-characters",
            fetch: (input, options) => SELF.fetch(input, options),
        },
        SELF,
        SELF,
    );
}

test("staging Media redirects only image reads to the authenticated site", async () => {
    const media = "https://media.pollinations.dev";
    const id = "b".repeat(64);
    for (const method of ["GET", "HEAD"]) {
        const response = await gate(`${media}/${id}?discard=1`, { method });
        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe(
            `${stagingOrigin}/media/${id}`,
        );
        expect(response.headers.get("Cache-Control")).toContain("no-store");
        expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
        expect(response.headers.has("Set-Cookie")).toBe(false);
    }
    expect((await gate(`${media}/auth/login`)).status).toBe(404);
    expect((await gate(`${media}/${id}`, { method: "POST" })).status).toBe(404);
    expect((await gate(`${media}/${id}.svg`)).status).toBe(404);
});

test("keeps the staging website private and refuses alternate origins", async () => {
    expect((await gate(`/media/${"a".repeat(64)}`)).status).toBe(404);
    const home = await gate("/");
    const body = await home.text();
    expect(body).toContain("/_gate/login.js");
    expect(body).toContain("Sign in with Pollinations");
    expect(body).not.toContain("/auth/logout");
    expect((await gate("/api/auth/ok")).status).toBe(404);
    const deepLink = await gate("/play", { headers: { Accept: "text/html" } });
    expect(await deepLink.text()).toBe(body);
    expect((await gate("/play", { method: "POST" })).status).toBe(404);
    expect(home.headers.get("Cache-Control")).toContain("no-store");
    expect(home.headers.get("X-Robots-Tag")).toContain("noindex");
    const robots = await gate("/robots.txt");
    expect(await robots.text()).not.toContain("Disallow");
    expect(robots.headers.get("X-Robots-Tag")).toContain("noindex");
    expect((await gate("/auth/session")).status).toBe(401);
    expect((await gate("/assets/private.js")).status).toBe(404);
    expect(
        (await gate("https://other.pollinations.dev/auth/login")).status,
    ).toBe(404);
    expect(
        (
            await gate("/auth/logout", {
                method: "POST",
                headers: { Origin: BASE },
            })
        ).status,
    ).toBe(403);
    expect(
        (
            await stagingRequest(
                new Request(stagingOrigin),
                {
                    sessionSecret: "",
                },
                SELF,
                SELF,
            )
        ).status,
    ).toBe(503);
});

test("only the staging site and Enter can submit the team logout form", async () => {
    for (const origin of [
        stagingOrigin,
        enterOrigin,
        "https://gen.pollinations.dev",
        "https://enter.pollinations.dev.example.org",
        "null",
        undefined,
    ]) {
        const response = await gate("/auth/logout", {
            method: "POST",
            headers: origin ? { Origin: origin } : {},
        });
        const allowed = origin === stagingOrigin || origin === enterOrigin;
        expect(response.status).toBe(allowed ? 303 : 403);
        expect(response.headers.has("Set-Cookie")).toBe(allowed);
        if (allowed) expect(response.headers.get("Location")).toBe("/");
    }
    expect(
        (await gate("/auth/logout", { headers: { Origin: enterOrigin } }))
            .status,
    ).toBe(405);
});

test("requires a team session for Enter and restricts renewal to its exact origin", async () => {
    const page = await gate("/auth/enter?next=keys");
    expect(await page.text()).toContain("/_gate/login.js");
    expect(page.headers.has("Set-Cookie")).toBe(false);
    for (const origin of [
        BASE,
        stagingOrigin,
        "https://gen.pollinations.dev",
        enterOrigin,
    ]) {
        const response = await gate("/auth/enter", {
            method: "POST",
            headers: { Origin: origin },
        });
        expect(response.status).toBe(origin === enterOrigin ? 401 : 403);
        expect(response.headers.has("Set-Cookie")).toBe(false);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
            origin === enterOrigin ? enterOrigin : null,
        );
    }
    expect((await gate("/auth/enter/check")).status).toBe(403);
});

const navigation = { Accept: "text/html", "Sec-Fetch-Dest": "document" };

test.for(["admin", "team", "user"])(
    "silent staging access checks %s through Enter and preserves the requested page",
    async (role, { googleSessionToken }) => {
        await drizzle(env.DB)
            .update(schema.user)
            .set({ role })
            .where(eq(schema.user.email, "test@example.com"));
        const path = "/auth/enter?next=keys";
        const start = await gate(path, { headers: navigation });
        expect(start.status).toBe(302);
        const flow = start.headers.get("Set-Cookie")?.split(";")[0];
        if (!flow) throw new Error("Missing staging OAuth flow");
        const url = new URL(start.headers.get("Location") || "");
        expect(url.searchParams.get("prompt")).toBe("none");
        const headers = {
            ...navigation,
            Cookie: `better-auth.session_token=${googleSessionToken}`,
        };
        const authorization = await SELF.fetch(url, {
            headers,
            redirect: "manual",
        });
        const callback = new URL(
            authorization.headers.get("Location") || "",
            BASE,
        );
        expect(callback.origin + callback.pathname).toBe(
            `${stagingOrigin}/auth/callback`,
        );
        expect(callback.searchParams.has("code")).toBe(true);
        const result = await gate(callback.href, { headers: { Cookie: flow } });
        const session = result.headers
            .getSetCookie()
            .find((c) => c.startsWith("pollinations_session="))
            ?.split(";")[0];
        if (role === "user") {
            expect(session).toBeUndefined();
            expect(result.headers.get("Location")).toBe(
                `${stagingOrigin}/?auth_error=team_required`,
            );
            expect(
                (
                    await gate("/?auth_error=team_required", {
                        headers: navigation,
                    })
                ).status,
            ).toBe(200);
            return;
        }
        expect(result.headers.get("Location")).toBe(stagingOrigin + path);
        if (!session) throw new Error("Missing team session");
        const enter = await gate(path, {
            headers: { ...navigation, Cookie: session },
        });
        expect(enter.headers.get("Location")).toBe(`${enterOrigin}/keys`);
        expect(
            enter.headers.getSetCookie().some((c) => c.includes("better-auth")),
        ).toBe(false);

        // A dashboard can never use the staging client's confirmation exception.
        url.searchParams.set("client_id", CLIENT_ID);
        url.searchParams.set("redirect_uri", REDIRECT_URI);
        const other = await SELF.fetch(url, { headers, redirect: "manual" });
        const target = new URL(other.headers.get("Location") || "", BASE);
        expect(target.searchParams.get("error")).toBe(
            "account_selection_required",
        );
        expect(target.searchParams.has("code")).toBe(false);
    },
);

test("missing and non-Google sessions return to the yellow page once", async ({
    sessionToken,
}) => {
    for (const cookie of ["", `better-auth.session_token=${sessionToken}`]) {
        const start = await gate("/play?model=test", { headers: navigation });
        const flow = start.headers.get("Set-Cookie")?.split(";")[0];
        if (!flow) throw new Error("Missing staging OAuth flow");
        const auth = await SELF.fetch(start.headers.get("Location") || "", {
            headers: { ...navigation, Cookie: cookie },
            redirect: "manual",
        });
        const callback = new URL(auth.headers.get("Location") || "", BASE);
        expect(callback.searchParams.get("error")).toBe(
            cookie ? "interaction_required" : "login_required",
        );
        const result = await gate(callback.href, { headers: { Cookie: flow } });
        expect(result.headers.get("Location")).toBe(
            `${stagingOrigin}/play?model=test&auth_error=login_required`,
        );
        const page = await gate(result.headers.get("Location") || "", {
            headers: navigation,
        });
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("/_gate/login.js");
        expect(page.headers.has("Set-Cookie")).toBe(false);
    }
});

test.for(["expired", "impersonated"])(
    "a verified but %s session cannot silently open staging",
    async (kind, { googleSessionToken }) => {
        const db = drizzle(env.DB);
        await db
            .update(schema.user)
            .set({ role: "admin" })
            .where(eq(schema.user.email, "test@example.com"));
        await db
            .update(schema.session)
            .set(
                kind === "expired"
                    ? { expiresAt: new Date(0) }
                    : { impersonatedBy: "other" },
            );
        const start = await gate("/", { headers: navigation });
        const response = await SELF.fetch(start.headers.get("Location") || "", {
            headers: {
                ...navigation,
                Cookie: `better-auth.session_token=${googleSessionToken}`,
            },
            redirect: "manual",
        });
        const target = new URL(response.headers.get("Location") || "", BASE);
        expect(target.searchParams.has("code")).toBe(false);
        expect(target.searchParams.get("error")).toBe(
            kind === "expired" ? "login_required" : "interaction_required",
        );
    },
);

test("parallel visits return to their own page and logout cancels pending checks", async () => {
    const paths = ["/play", "/auth/enter?next=keys"];
    const starts = await Promise.all(
        paths.map((path) => gate(path, { headers: navigation })),
    );
    const cookies = starts.map(
        (start) => start.headers.get("Set-Cookie")?.split(";")[0] ?? "",
    );
    const headers = { Cookie: cookies.join("; ") };
    for (const [i, start] of starts.entries()) {
        const url = new URL(start.headers.get("Location") || "");
        const callback = new URL("/auth/callback", stagingOrigin);
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        callback.searchParams.set("error", "login_required");
        const result = await gate(callback.href, { headers });
        const expected = new URL(paths[i], stagingOrigin);
        expected.searchParams.set("auth_error", "login_required");
        expect(result.headers.get("Location")).toBe(expected.href);
        expect(result.headers.getSetCookie()).toHaveLength(1);
        expect(result.headers.getSetCookie()[0].split("=")[0]).toBe(
            cookies[i].split("=")[0],
        );
    }
    const logout = await gate("/auth/logout", {
        method: "POST",
        headers: { ...headers, Origin: enterOrigin },
    });
    for (const entry of cookies)
        expect(
            logout.headers
                .getSetCookie()
                .some(
                    (c) =>
                        c.startsWith(`${entry.split("=")[0]}=`) &&
                        c.includes("Max-Age=0"),
                ),
        ).toBe(true);
});

test("explicit staging logout keeps the browser signed out on reload and direct links", async () => {
    const logout = await gate("/auth/logout", {
        method: "POST",
        headers: { Origin: enterOrigin },
    });
    const marker = logout.headers
        .getSetCookie()
        .find((c) => c.startsWith("__Host-staging_signed_out="));
    if (!marker) throw new Error("No sign-out marker");
    expect(marker).not.toContain("Domain=");
    for (const path of ["/", "/auth/enter?next=account", "/play"]) {
        const page = await gate(path, {
            headers: { ...navigation, Cookie: marker.split(";")[0] },
        });
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("/_gate/login.js");
    }
    const explicit = await gate("/auth/login", {
        headers: { ...navigation, Cookie: marker.split(";")[0] },
    });
    expect(
        new URL(explicit.headers.get("Location") || "").searchParams.get(
            "prompt",
        ),
    ).toBe("select_account");
});

test("only the registered staging callback can request direct Google sign-in", async () => {
    const start = await gate("/auth/login");
    const url = new URL(start.headers.get("Location") || "");
    const request = () =>
        SELF.fetch(url, {
            headers: { Accept: "text/html" },
            redirect: "manual",
        });
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    const invalid = await request();
    expect(invalid.headers.get("Location")).not.toContain(
        "accounts.google.com",
    );
    url.searchParams.set("client_id", CLIENT_ID);
    const dashboard = await request();
    expect(
        new URL(dashboard.headers.get("Location") || "", BASE).pathname,
    ).toBe("/app/sign-in");
});

test.for(["cancelled", "unverified"] as const)(
    "a %s Google sign-in returns to staging without a team session",
    async (reason, { googleSessionToken: _google, mocks }) => {
        await mocks.enable("google", "tinybird");
        const start = await gate("/auth/login");
        const authorization = await SELF.fetch(
            start.headers.get("Location") || "",
            {
                headers: {
                    Accept: "text/html",
                    "Sec-Fetch-Mode": "navigate",
                    "Sec-Fetch-Site": "cross-site",
                },
                redirect: "manual",
            },
        );
        expect(authorization.status).toBe(302);
        const google = new URL(
            authorization.headers.get("Location") || "",
            BASE,
        );
        expect(google.origin).toBe("https://accounts.google.com");
        const callback = new URL(google.searchParams.get("redirect_uri") || "");
        callback.searchParams.set(
            "state",
            google.searchParams.get("state") || "",
        );
        if (reason === "cancelled")
            callback.searchParams.set("error", "access_denied");
        else {
            mocks.google.state.user.emailVerified = false;
            callback.searchParams.set("code", "test-code");
        }
        const denied = await SELF.fetch(callback, {
            headers: {
                Cookie: authorization.headers.get("Set-Cookie") || "",
                Accept: "text/html",
            },
            redirect: "manual",
        });
        const target = new URL(denied.headers.get("Location") || "", BASE);
        expect(target.origin + target.pathname).toBe(
            `${stagingOrigin}/auth/callback`,
        );
        const result = await gate(target.href, {
            headers: {
                Cookie: start.headers.get("Set-Cookie")?.split(";")[0] ?? "",
            },
        });
        expect(result.headers.get("Location")).toBe(
            reason === "cancelled"
                ? `${stagingOrigin}/?auth_error=cancelled`
                : `${stagingOrigin}/?auth_error=team_required`,
        );
        expect(result.headers.get("Set-Cookie")).not.toContain(
            "pollinations_session=",
        );
    },
);

test.for(["admin", "team", "user,team", "user"])(
    "checks %s through the staging gate and keeps dashboard privileges separate",
    async (role, { googleSessionToken: sessionToken, mocks }) => {
        await mocks.enable("google", "tinybird");
        const db = drizzle(env.DB);
        await db
            .update(schema.user)
            .set({ role })
            .where(eq(schema.user.email, "test@example.com"));
        const start = await gate(
            "/auth/login?return_to=%2Fauth%2Fenter%3Fnext%3Dkeys",
        );
        const flow = start.headers.get("Set-Cookie")?.split(";")[0];
        if (!flow) throw new Error("Missing staging OAuth flow");
        const url = new URL(start.headers.get("Location") || "");
        expect(url.searchParams.get("redirect_uri")).toBe(
            `${stagingOrigin}/auth/callback`,
        );
        expect(url.searchParams.get("scope")).toBe("openid profile email");
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        const enterCookie = `better-auth.session_token=${sessionToken}`;
        expect(url.searchParams.get("prompt")).toBe("select_account");
        const authorization = await SELF.fetch(url, {
            headers: {
                ...(role === "admin" ? {} : { Cookie: enterCookie }),
                Accept: "text/html",
            },
            redirect: "manual",
        });
        expect(authorization.status).toBe(302);
        const google = new URL(
            authorization.headers.get("Location") || "",
            BASE,
        );
        expect(google.origin).toBe("https://accounts.google.com");
        expect(google.searchParams.get("prompt")).toBe("select_account");
        const googleCallback = new URL(
            google.searchParams.get("redirect_uri") || "",
        );
        expect(googleCallback.href).toBe(`${BASE}/api/auth/callback/google`);
        googleCallback.searchParams.set(
            "state",
            google.searchParams.get("state") || "",
        );
        googleCallback.searchParams.set("code", "test-code");
        const complete = await SELF.fetch(googleCallback, {
            headers: {
                Cookie: authorization.headers.get("Set-Cookie") || "",
                Accept: "text/html",
            },
            redirect: "manual",
        });
        expect(complete.status).toBe(302);
        const callback = new URL(complete.headers.get("Location") || "", BASE);
        expect(callback.pathname).toBe("/auth/callback");
        expect(callback.searchParams.get("state")).toBe(
            url.searchParams.get("state"),
        );
        expect(callback.origin).toBe(stagingOrigin);
        const result = await gate(callback.href, { headers: { Cookie: flow } });
        const session = result.headers
            .getSetCookie()
            .find((c) => c.startsWith("pollinations_session="))
            ?.split(";")[0];
        if (role === "user") {
            expect(session).toBeUndefined();
            expect(result.headers.get("Location")).toBe(
                `${stagingOrigin}/?auth_error=team_required`,
            );
            return;
        }
        expect(result.headers.get("Location")).toBe(
            `${stagingOrigin}/auth/enter?next=keys`,
        );
        if (!session) throw new Error("Missing staging session");
        const headers = { Cookie: session };
        const enter = await gate("/auth/enter?next=keys", { headers });
        expect(enter.status).toBe(302);
        const destination = new URL(enter.headers.get("Location") ?? "");
        expect(destination.href).toBe(`${enterOrigin}/keys`);
        // Only registered pages can be carried through the team gate.
        const removed = await gate("/auth/enter?next=invite", { headers });
        expect(removed.headers.get("Location")).toBe(`${enterOrigin}/account`);
        const error = await gate("/auth/enter?next=error", { headers });
        expect(error.headers.get("Location")).toBe(`${enterOrigin}/error`);
        expect(
            (
                await gate("/auth/enter?next=//example.com", { headers })
            ).headers.get("Location"),
        ).toBe(`${enterOrigin}/account`);
        expect(
            (
                await gate("/auth/enter?next=https://example.com", { headers })
            ).headers.get("Location"),
        ).toBe(`${enterOrigin}/account`);
        const pass = enter.headers
            .getSetCookie()
            .find((c) => c.startsWith("__Secure-staging_enter="));
        if (!pass) throw new Error("Missing Enter pass");
        for (const attribute of [
            "Secure",
            "HttpOnly",
            "SameSite=Lax",
            "Domain=pollinations.dev",
        ])
            expect(pass).toContain(attribute);
        const lifetime = Number(pass.match(/Max-Age=(\d+)/)?.[1]);
        expect(lifetime).toBeGreaterThan(0);
        expect(lifetime).toBeLessThanOrEqual(60);
        const proof = pass.split(";")[0];
        expect(decodeURIComponent(proof)).toMatch(
            /^__Secure-staging_enter=\d+\.[^;]+$/,
        );
        const check = (Cookie: string) =>
            gate("/auth/enter/check", { headers: { Cookie } });
        expect((await check(proof)).status).toBe(204);
        expect((await check(proof.replace("=", "=1"))).status).toBe(403);
        expect((await check(session)).status).toBe(403);
        const renew = await gate("/auth/enter", {
            method: "POST",
            headers: { ...headers, Origin: enterOrigin },
        });
        expect(renew.status).toBe(204);
        expect(renew.headers.get("Access-Control-Allow-Credentials")).toBe(
            "true",
        );
        expect(renew.headers.has("Set-Cookie")).toBe(true);
        // Use the real Enter Worker as the downstream service in this test.
        expect((await gate("/media/invalid", { headers })).status).toBe(404);
        expect(
            (await gate(`/media/${"a".repeat(64)}`, { headers })).status,
        ).toBe(404);
        const home = await gate("/api/auth/ok", { headers });
        expect(await home.json()).toMatchObject({ ok: true });
        const downstream = await gate("/api/auth/get-session", {
            headers: { Cookie: `${session}; ${enterCookie}` },
        });
        expect(await downstream.json()).toBeNull();
        expect(home.headers.get("Cache-Control")).toContain("no-store");
        if (role === "team") {
            const { profile } = await completeFlow(sessionToken);
            expect(profile.role).toBe("user");
            await db
                .update(schema.user)
                .set({ banned: true })
                .where(eq(schema.user.email, "test@example.com"));
            vi.useFakeTimers({ toFake: ["Date"] });
            try {
                // A late renewal must not start another minute of access.
                const deadline = Number(proof.split("=")[1].split(".")[0]);
                vi.setSystemTime(deadline - 1000);
                const late = await gate("/auth/enter", {
                    method: "POST",
                    headers: { ...headers, Origin: enterOrigin },
                });
                expect(late.status).toBe(204);
                const latePass = late.headers
                    .getSetCookie()
                    .find((c) => c.startsWith("__Secure-staging_enter="));
                expect(latePass).toContain("Max-Age=1;");
                expect(latePass?.split(";")[0]).toBe(proof);
                expect((await check(proof)).status).toBe(204);
                vi.setSystemTime(deadline);
                expect((await check(proof)).status).toBe(403);
                expect(
                    (
                        await gate("/auth/enter", {
                            method: "POST",
                            headers: { ...headers, Origin: enterOrigin },
                        })
                    ).status,
                ).toBe(401);
                expect((await gate("/auth/session", { headers })).status).toBe(
                    401,
                );
            } finally {
                vi.useRealTimers();
            }
        }
        const logout = await gate("/auth/logout", {
            method: "POST",
            headers: { ...headers, Origin: stagingOrigin },
        });
        expect(logout.status).toBe(303);
        expect(
            logout.headers
                .getSetCookie()
                .some(
                    (c) =>
                        c.startsWith("__Secure-staging_enter=;") &&
                        c.includes("Max-Age=0"),
                ),
        ).toBe(true);
        expect(
            logout.headers
                .getSetCookie()
                .some(
                    (c) =>
                        c.startsWith("pollinations_session=;") &&
                        c.includes("Max-Age=0"),
                ),
        ).toBe(true);
    },
);

test.for(["google", "github"] as const)(
    "only a Google sign-in resumes the signed OAuth request (%s)",
    async (provider, { sessionToken, mocks }) => {
        await mocks.enable(provider, "tinybird");
        const authorization = await authorize(sessionToken);
        const loginPage = new URL(
            authorization.headers.get("Location") || "",
            BASE,
        );
        expect(loginPage.pathname).toBe("/app/sign-in");
        const onRequest = oauthProviderClient().fetchPlugins[0].hooks.onRequest;
        const context = {
            method: "POST",
            headers: new Headers({ "Content-Type": "application/json" }),
            body: JSON.stringify({
                provider,
                callbackURL: oauthSignInCallback(loginPage.toString()),
            }),
        };
        vi.stubGlobal("window", { location: { search: loginPage.search } });
        try {
            await onRequest(context as Parameters<typeof onRequest>[0]);
        } finally {
            vi.unstubAllGlobals();
        }
        expect(JSON.parse(context.body).oauth_query).toContain("sig=");
        const metadata = await SELF.fetch(
            `${BASE}/api/auth/oauth2/public-client-prelogin`,
            {
                method: "POST",
                headers: context.headers,
                body: JSON.stringify({
                    client_id: CLIENT_ID,
                    oauth_query: JSON.parse(context.body).oauth_query,
                }),
            },
        );
        expect(metadata.status).toBe(200);
        expect(await metadata.json()).toMatchObject({
            client_name: "Pollinations Observability",
        });
        const tampered = await SELF.fetch(
            `${BASE}/api/auth/oauth2/public-client-prelogin`,
            {
                method: "POST",
                headers: context.headers,
                body: JSON.stringify({
                    client_id: CLIENT_ID,
                    oauth_query: "sig=invalid",
                }),
            },
        );
        expect(tampered.status).toBe(400);

        const existing = `better-auth.session_token=${sessionToken}`;
        context.headers.set("Cookie", existing);
        context.headers.set("Origin", BASE);
        const social = await SELF.fetch(`${BASE}/api/auth/sign-in/social`, {
            method: "POST",
            headers: context.headers,
            body: context.body,
        });
        expect(social.status).toBe(200);
        const signup = (await social.json()) as { url: string };
        const callback = new URL(`${BASE}/api/auth/callback/${provider}`);
        callback.searchParams.set("code", "test-code");
        callback.searchParams.set(
            "state",
            new URL(signup.url).searchParams.get("state") || "",
        );
        const completed = await SELF.fetch(callback, {
            headers: {
                Cookie: `${existing}; ${social.headers.get("Set-Cookie")}`,
                Accept: "text/html",
            },
            redirect: "manual",
        });
        expect(completed.status).toBe(302);
        // The provider plugin resumes the signed request inside the callback, so
        // only Google's return may land on the app with a code.
        const app = new URL(completed.headers.get("Location") || "", BASE);
        if (provider === "github") {
            expect(app.origin + app.pathname).toBe(`${BASE}/app/sign-in`);
            expect(app.searchParams.has("code")).toBe(false);
            return;
        }
        expect(app.origin + app.pathname).toBe(REDIRECT_URI);
        expect(app.searchParams.get("state")).toBe("test-state");
        expect(app.searchParams.get("code")).toBeTruthy();
        const token = await exchangeCode(app.searchParams.get("code") || "");
        expect(token.status).toBe(200);
    },
);

for (const [app, clientId] of [
    ["kpi", "pk_Bxny9FSNDpousKqW"],
    ["economics", "pk_LBL0KnkHI6AZopCc"],
    ["observability", CLIENT_ID],
]) {
    for (const domain of ["myceli.ai", "pollinations.ai"]) {
        test(`accepts the registered ${app}.${domain} callback`, async ({
            googleSessionToken: sessionToken,
        }) => {
            const redirectUri = `https://${app}.${domain}/auth/callback`;
            const response = await authorize(
                sessionToken,
                redirectUri,
                clientId,
            );
            const callback = await confirmDashboardAccount(
                response,
                `better-auth.session_token=${sessionToken}`,
            );
            expect(callback.origin + callback.pathname).toBe(redirectUri);
            expect(callback.searchParams.get("code")).toBeTruthy();
            expect(callback.searchParams.has("error")).toBe(false);
        });
    }
}

test("accepts the registered docs and pitch callbacks", async ({
    googleSessionToken: sessionToken,
}) => {
    for (const redirectUri of [
        "https://docs.pollinations.ai/auth/callback",
        "https://pitch.pollinations.ai/auth/callback",
        "https://preview.myceli-ai-docs.pages.dev/auth/callback",
        "https://preview.myceli-ai-pitch.pages.dev/auth/callback",
    ]) {
        const response = await authorize(
            sessionToken,
            redirectUri,
            "pk_1cB3vDyI6HNrunSV",
        );
        const callback = await confirmDashboardAccount(
            response,
            `better-auth.session_token=${sessionToken}`,
        );
        expect(callback.origin + callback.pathname).toBe(redirectUri);
        expect(callback.searchParams.get("code")).toBeTruthy();
    }
});
