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

// Only resume the signed sign-in redirect issued by Better Auth for staging.
function stagingLogin(request: Request, response: Response) {
    if (request.method !== "GET" || response.status !== 302) return;
    const login = new URL(response.headers.get("Location") ?? "", request.url);
    const params = login.searchParams;
    if (
        login.origin !== new URL(request.url).origin ||
        login.pathname !== "/app/sign-in" ||
        params.get("client_id") !== STAGING_GATE.clientId ||
        params.get("redirect_uri") !== `${STAGING_GATE.origin}/auth/callback` ||
        params.get("prompt") !== "select_account" ||
        !params.has("sig")
    )
        return;
    return login;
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
        const auth = createAuth(c.env, c.executionCtx, (message) => {
            logged ??= message;
        });
        let response = await auth.handler(c.req.raw);
        const authorize = c.req.path === "/api/auth/oauth2/authorize";
        const login =
            (authorize || c.req.path === "/api/auth/callback/google") &&
            stagingLogin(c.req.raw, response);
        if (login) {
            const cancel = new URL("/auth/callback", STAGING_GATE.origin);
            const state = login.searchParams.get("state");
            if (state) cancel.searchParams.set("state", state);
            // A second challenge after Google means verification failed. Never loop.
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
            response = await auth.api.signInSocial({
                body,
                headers: c.req.raw.headers,
                asResponse: true,
            });
        }
        if (response.status >= 500)
            await reportServerError(
                c,
                new Error(logged ?? `Better Auth answered ${response.status}`),
                response.status,
            );
        if (!login) return response;
        if (!response.ok || !response.headers.has("Location"))
            return c.redirect(`${STAGING_GATE.origin}/?auth_error=unavailable`);

        // Better Auth returns JSON with the Google URL and state cookie in its headers.
        const headers = new Headers(response.headers);
        headers.set("Cache-Control", "no-store");
        return new Response(null, { status: 302, headers });
    });

export const api = new Hono<Env>()
    .route("/auth", authRoutes)
    .route("/quests", questLeaderboardRoutes)
    .route("/", frontendApi)
    .route("/webhooks", stripeWebhooksRoutes)
    .route("/webhooks", githubSecretScanningRoutes)
    .route("/admin", adminRoutes);
