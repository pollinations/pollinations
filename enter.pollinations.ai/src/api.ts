import { reportServerError } from "@shared/error.ts";
import { Hono } from "hono";
import { createAuth } from "./auth.ts";
import type { Env } from "./env.ts";
import { frontendApi } from "./frontend-api.ts";
import { adminRoutes } from "./routes/admin.ts";
import { githubSecretScanningRoutes } from "./routes/github-secret-scanning.ts";
import { questLeaderboardRoutes } from "./routes/quest-leaderboard.ts";
import { stripeWebhooksRoutes } from "./routes/stripe-webhooks.ts";
import { STAGING_GATE } from "./staging-client.ts";

// Only this registered client can ask to reuse a verified Google session.
// Reject ambiguous requests before making an exception to dashboard confirmation.
function stagingRequest(
    params: URLSearchParams,
    prompt: "none" | "select_account",
) {
    return (
        params.getAll("client_id").length === 1 &&
        params.get("client_id") === STAGING_GATE.clientId &&
        params.getAll("redirect_uri").length === 1 &&
        params.get("redirect_uri") === `${STAGING_GATE.origin}/auth/callback` &&
        params.getAll("prompt").length === 1 &&
        params.get("prompt") === prompt
    );
}

// Read only the redirect Better Auth generated after validating the client,
// callback and PKCE. The signed query resumes the same flow after Google.
function stagingLogin(response: Response, requestUrl: string) {
    const location = response.headers.get("Location");
    if (response.status !== 302 || !location) return;
    const login = new URL(location, requestUrl);
    const params = login.searchParams;
    if (
        login.origin === new URL(requestUrl).origin &&
        login.pathname === "/app/sign-in" &&
        stagingRequest(params, "select_account") &&
        params.has("sig")
    )
        return login;
    return undefined;
}

// API keys are managed only through /account/keys, which validates redirect
// URIs (rejecting javascript:/data: schemes) and strips server-only metadata.
// Better Auth's native api-key endpoints store caller metadata verbatim and
// duplicate that API, so they are all blocked.
const authRoutes = new Hono<Env>()
    .all("/api-key/*", (c) =>
        c.json({ error: "Manage API keys through /account/keys" }, 405),
    )
    .on(["GET", "POST"], "*", async (c) => {
        // Better Auth answers its own 5xx: report it with the first error
        // Better Auth logged, which carries the cause (a D1 failure).
        let logged: string | undefined;
        const authorize = c.req.path === "/api/auth/oauth2/authorize";
        const silentStaging =
            authorize &&
            c.req.method === "GET" &&
            stagingRequest(new URL(c.req.url).searchParams, "none");
        const auth = createAuth(
            c.env,
            c.executionCtx,
            (message) => {
                logged ??= message;
            },
            silentStaging,
        );
        const response = await auth.handler(c.req.raw);
        const login =
            c.req.method === "GET" &&
            (authorize || c.req.path === "/api/auth/callback/google") &&
            stagingLogin(response, c.req.url);
        if (login) {
            const cancel = new URL("/auth/callback", STAGING_GATE.origin);
            cancel.searchParams.set(
                "state",
                login.searchParams.get("state") ?? "",
            );
            // A second login challenge after Google means the session did
            // not meet Enter’s verification requirement. Never loop.
            if (!authorize) {
                cancel.searchParams.set("error", "login_required");
                return c.redirect(cancel.href);
            }
            const body = {
                provider: "google" as const,
                oauth_query: login.searchParams.toString(),
                callbackURL: login.href,
                errorCallbackURL: cancel.href,
            };
            const social = await auth.api.signInSocial({
                body,
                headers: c.req.raw.headers,
                asResponse: true,
            });
            if (!social.ok || !social.headers.has("Location")) {
                if (social.status >= 500)
                    await reportServerError(
                        c,
                        new Error(logged ?? "Google sign-in unavailable"),
                        social.status,
                    );
                return c.redirect(
                    `${STAGING_GATE.origin}/?auth_error=unavailable`,
                );
            }
            const headers = new Headers(social.headers);
            headers.set("Cache-Control", "no-store");
            return new Response(null, { status: 302, headers });
        }
        if (response.status >= 500)
            await reportServerError(
                c,
                new Error(logged ?? `Better Auth answered ${response.status}`),
                response.status,
            );
        return response;
    });

export const api = new Hono<Env>()
    .route("/auth", authRoutes)
    .route("/quests", questLeaderboardRoutes)
    .route("/", frontendApi)
    .route("/webhooks", stripeWebhooksRoutes)
    .route("/webhooks", githubSecretScanningRoutes)
    .route("/admin", adminRoutes);
