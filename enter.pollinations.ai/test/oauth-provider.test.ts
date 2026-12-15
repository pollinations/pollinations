import { env, SELF } from "cloudflare:test";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import * as schema from "@shared/db/better-auth.ts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, vi } from "vitest";
import staging from "../../operations/infrastructure/staging/worker.ts";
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
        const redirect = await confirmDashboardAccount(
            await authorize(sessionToken),
            Cookie,
        );
        expect(redirect.origin + redirect.pathname).toBe(`${BASE}/app/sign-in`);
        expect(redirect.searchParams.has("code")).toBe(false);
    });

    test("the retired staging client cannot authorize", async ({
        googleSessionToken,
    }) => {
        const response = await authorize(
            googleSessionToken,
            `${stagingOrigin}/auth/callback`,
            "pk_internal_staging",
        );
        const redirect = new URL(response.headers.get("Location") || "", BASE);
        expect(redirect.origin).toBe(new URL(BASE).origin);
        expect(redirect.searchParams.get("error")).toBe("invalid_client");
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
function site(path: string, method = "GET") {
    return staging.fetch(
        new Request(new URL(path, stagingOrigin), { method }),
        { WEBSITE: SELF },
    );
}

test("staging serves the site without OAuth and retires the team endpoints", async () => {
    const robots = await site("/robots.txt");
    expect(await robots.text()).toContain("Allow: /");
    expect(robots.headers.get("x-robots-tag")).toContain("noindex");
    for (const path of [
        "/auth/login",
        "/auth/enter",
        "/auth/callback",
        "/api/auth/ok",
        "/_gate/login.js",
        "https://other.pollinations.dev/",
    ]) {
        expect((await site(path)).status).toBe(404);
    }
    expect((await site("/", "POST")).status).toBe(404);
});

test("both private image URLs redirect only raster candidates to Enter", async () => {
    const media = "https://media.pollinations.dev";
    const id = "a".repeat(64);
    for (const path of [`${media}/${id}`, `/media/${id}`]) {
        for (const method of ["GET", "HEAD"]) {
            const response = await site(`${path}?discard=1`, method);
            expect(response.status).toBe(302);
            expect(response.headers.get("location")).toBe(
                `https://enter.pollinations.dev/api/account/media/${id}`,
            );
            expect(response.headers.has("set-cookie")).toBe(false);
        }
        expect((await site(path, "POST")).status).toBe(404);
        expect((await site(`${path}.svg`)).status).toBe(404);
    }
    expect((await site(`${media}/auth/login`)).status).toBe(404);
});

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
