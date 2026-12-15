import { rateLimitAddress } from "@shared/client-ip.ts";
import { nameD1Caller, withD1Calls } from "@shared/d1-calls.ts";
import { handleError } from "@shared/error.ts";
import { ensureConfigured } from "@shared/logger.ts";
import { requestId } from "@shared/middleware/request-id.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { isIsolatedStaging } from "@shared/public-urls.ts";
import {
    hashRateLimitKey,
    limit,
    rateLimit,
    recordDenial,
} from "@shared/rate-limit.ts";
import { createCookieGetter } from "better-auth/cookies";
import { parseCookies } from "better-call";
import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { api } from "./api.ts";
import type { Env } from "./env.ts";
import { logger } from "./middleware/logger.ts";
import { deleteExpiredDeviceCodes } from "./routes/device.ts";
import { createDocsRoutes } from "./routes/docs.ts";
import { refreshQuestBoards } from "./routes/quest-leaderboard.ts";
import { getCurrentGenOrigin, wellKnownRoutes } from "./routes/well-known.ts";
import { handleCodeAgentOutbound } from "./services/code-agent-outbound.ts";
import { enforceCommunityModelHealth } from "./services/community-model-health.ts";

export { LibraryReceipts } from "./services/media-library-receipts.ts";

function stripTrailingSlash(path: string): string {
    return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function isApiDocsPath(path: string): boolean {
    return path === "/api/docs" || path.startsWith("/api/docs/");
}

function redirectLegacyDocs(c: Context<Env>): Response {
    const reqUrl = new URL(c.req.url);
    const publicOrigin = new URL(getPublicOrigin(c));
    const url = new URL(reqUrl.pathname + reqUrl.search, publicOrigin);
    url.hostname = url.hostname.replace(/(^|\.)enter\./, "$1gen.");
    url.protocol = "https:";
    url.pathname = url.pathname.replace(/^\/api\/docs(?=\/|$)/, "/docs");
    url.pathname = stripTrailingSlash(url.pathname);
    return c.redirect(url.toString(), 301);
}

/**
 * Routes anyone can call that reach D1 on every request. A per-IP limit does
 * not stop a flood spread over many addresses, so each is also capped in
 * total at one location, far above its real traffic (a few requests a minute
 * across the platform), before any D1 call. Each address is counted first, so
 * one visitor cannot use up a route's total for everyone at its location.
 */
const PUBLIC_D1_ROUTES = [
    "/api/device/code",
    "/api/device/info",
    "/api/app-lookup",
    "/api/x402/keys/",
    "/api/auth/callback/",
    "/api/auth/reset-password",
    "/api/auth/sign-in/social",
    "/api/auth/sign-out",
    "/api/auth/oauth2/",
    // Also one Tinybird write per request, from a quota billing events share.
    "/api/referral",
    // Page-view beacons: one Tinybird write each, D1 only when signed in.
    "/api/analytics/",
];

const app = new Hono<Env>()
    .use(
        "*",
        cors({
            origin: "*",
            allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
            allowHeaders: [],
            exposeHeaders: ["Content-Length", "Content-Disposition"],
            maxAge: 600,
        }),
    )
    .use("*", requestId())
    .use("*", recordDenial)
    .use("*", nameD1Caller)
    .use("*", logger)
    // Prevent search engines from indexing API responses (except docs)
    .use("/api/*", async (c, next) => {
        await next();
        if (!isApiDocsPath(c.req.path)) {
            c.header("X-Robots-Tag", "noindex, nofollow");
        }
    })
    // Webhooks and the public token endpoints read the whole body before
    // they can refuse it. The largest real body is a 5 MB inline site
    // deploy, which keeps its own limit and message; files of bigger sites
    // go straight to Cloudflare.
    .use(
        "/api/*",
        bodyLimit({
            maxSize: 8 * 1024 * 1024,
            onError: () => {
                throw new HTTPException(413, {
                    message: "Request body exceeds the 8 MiB limit.",
                });
            },
        }),
    )
    .use("/api/*", rateLimit({ byIp: false }))
    .use("/api/*", async (c, next) => {
        const route = PUBLIC_D1_ROUTES.find((prefix) =>
            c.req.path.startsWith(prefix),
        );
        if (route) {
            // Gen's internal calls carry no client address, only the total.
            const ip = c.req.header("cf-connecting-ip");
            if (ip)
                await limit(
                    c,
                    "PUBLIC_ROUTE_IP_RATE_LIMITER",
                    `${route}:ip:${rateLimitAddress(ip)}`,
                    60,
                    route,
                );
            await limit(c, "PUBLIC_ROUTE_RATE_LIMITER", route, 60, route);
        }
        // A signed-in session costs D1 two reads before its account is
        // known. Better Auth refuses a made-up cookie by its signature
        // without D1, so counting per session token bounds what one session
        // can cost from any number of addresses. The token is read exactly
        // as authentication reads it: Better Auth's cookie name for this
        // environment, better-call's parser, signature dropped.
        const signed = parseCookies(c.req.header("cookie") ?? "").get(
            createCookieGetter({ baseURL: c.env.BETTER_AUTH_URL })(
                "session_token",
            ).name,
        );
        if (signed) {
            await limit(
                c,
                "SESSION_COOKIE_RATE_LIMITER",
                await hashRateLimitKey(
                    signed.slice(0, signed.lastIndexOf(".")),
                ),
                60,
            );
        }
        await next();
    })
    .route("/api/docs", createDocsRoutes(api))
    .all("/api/docs", redirectLegacyDocs)
    .all("/api/docs/", redirectLegacyDocs)
    .all("/api/docs/*", redirectLegacyDocs)
    .all("/api/generate/*", (c) => {
        const genOrigin = getCurrentGenOrigin(c);
        const { pathname, search } = new URL(c.req.url);
        c.header("Deprecation", "true");
        c.header("Link", `<${genOrigin}>; rel="successor-version"`);
        return c.redirect(
            `${genOrigin}${pathname.replace(/^\/api\/generate/, "")}${search}`,
            308,
        );
    })
    .route("/.well-known", wellKnownRoutes)
    .route("/api", api);

app.notFound(async (c: Context<Env>) => {
    return await handleError(new HTTPException(404), c);
});

app.onError(handleError);

export default {
    fetch(request, env, ctx) {
        if (env.CODE_AGENT_CONTEXT) {
            return handleCodeAgentOutbound(request, env.CODE_AGENT_CONTEXT);
        }
        return withD1Calls(
            "enter",
            env,
            ctx,
            () => ({ route_path: "", method: request.method }),
            () => app.fetch(request, env, ctx),
        );
    },
    // Every 15 minutes (wrangler.toml).
    scheduled: (controller, env, ctx) =>
        withD1Calls(
            "enter",
            env,
            ctx,
            () => ({ route_path: controller.cron, method: "CRON" }),
            async () => {
                // Requests configure logging in middleware; a cron-only
                // isolate would otherwise drop every log line.
                await ensureConfigured({
                    level: env.LOG_LEVEL || "debug",
                    format: env.LOG_FORMAT || "text",
                });
                // Track each cleanup separately from the quest board refresh.
                ctx.waitUntil(deleteExpiredDeviceCodes(env.DB));
                if (isIsolatedStaging(env)) return;
                ctx.waitUntil(
                    env.DB.prepare(
                        "DELETE FROM media_extension WHERE rowid IN (SELECT rowid FROM media_extension WHERE expires_at <= ? ORDER BY expires_at LIMIT 1000)",
                    )
                        .bind(Date.now())
                        .run(),
                );
                // The no-success rule counts days and scans the shared D1:
                // once a day, on the first tick after 00:00 UTC.
                const tick = new Date(controller.scheduledTime);
                if (tick.getUTCHours() === 0 && tick.getUTCMinutes() < 15)
                    ctx.waitUntil(
                        enforceCommunityModelHealth(
                            env,
                            controller.scheduledTime,
                        ),
                    );
                await refreshQuestBoards(env);
            },
        ),
} satisfies ExportedHandler<Env["Bindings"]>;
