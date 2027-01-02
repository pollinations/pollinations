/**
 * gen.pollinations.ai - API generation gateway
 *
 * Generation, account API, and docs routes are handled in this worker. Auth,
 * billing UI, and other control-plane routes remain owned by enter.pollinations.ai.
 *
 * URL Mapping:
 *   gen.pollinations.ai/              -> docs SEO landing
 *   gen.pollinations.ai/docs          -> docs handled locally
 *   gen.pollinations.ai/models        -> generation models
 *   gen.pollinations.ai/account/*     -> enter account API
 *   gen.pollinations.ai/quests/catalog -> public quest catalog from enter
 *   gen.pollinations.ai/image/*       -> image generation
 *   gen.pollinations.ai/text/*        -> text generation
 *   gen.pollinations.ai/audio/*       -> audio generation
 *   gen.pollinations.ai/video/*       -> video generation
 *   gen.pollinations.ai/v1/*          -> OpenAI-compatible generation
 */

import {
    nameD1Caller,
    withD1Calls,
    withD1DisconnectDeadline,
} from "@shared/d1-calls.ts";
import { handleError } from "@shared/error.ts";
import { requestId } from "@shared/middleware/request-id.ts";
import { getPublicOrigin, siblingOrigin } from "@shared/public-origin.ts";
import { isIsolatedStaging } from "@shared/public-urls.ts";
import { recordDenial } from "@shared/rate-limit.ts";
import {
    getMcpOAuthScopes,
    getMcpServerDefinition,
} from "@shared/registry/mcp.ts";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { PatternRouter } from "hono/router/pattern-router";
import type { Env } from "@/env.ts";
import {
    acceptsMarkdown,
    agentDiscoveryLinks,
} from "@/middleware/agent-discovery.ts";
import { logger } from "@/middleware/logger.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import {
    GENERATION_HANDOFF_PATH,
    generationHandoffRoutes,
} from "@/utils/execute-generation.ts";
import { cleanupDubs, reportDubbingReview } from "./audio/dubbing.ts";
import { refreshCommunityCatalog } from "./community-models.ts";
import { checkGpuBackups } from "./image/gpuBackup.ts";
import {
    ingestMediaReceipts,
    type MediaLibraryReceipt,
} from "./media/library-receipts.ts";
import { audioRoutes } from "./routes/audio.ts";
import { stopExpiredAzureSandboxes } from "./routes/azure-sandboxes.ts";
import {
    buildMergedOpenApiSpec,
    createDocsRoutes,
    docsPagePaths,
    LLMS_FULL_TEXT,
} from "./routes/docs.ts";
import {
    E2B_PATH,
    e2bRoutes,
    keepSandboxes,
    sandboxPortHost,
    servePort,
} from "./routes/e2b.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { mcpCardRoutes } from "./routes/mcp-card.ts";
import { createMessagesRoutes } from "./routes/messages.ts";
import { updateHiddenCommunityModels } from "./routes/model-catalog.ts";
import {
    modelStatsRoutes,
    modelStatusRoutes,
    publicStatsRoutes,
} from "./routes/model-status.ts";
import { proxyRoutes } from "./routes/proxy.ts";
import { deleteLeftoverVoices } from "./routes/qwen-voice-clone.ts";
import { docsLandingHtml, manifestResponse } from "./routes/seo.ts";
import { stemSeparationRoutes } from "./routes/stem-separation.ts";
import { wellKnownRoutes } from "./routes/well-known.ts";
import { serveSite } from "./sites.ts";

export { AzurePortWake } from "./durable-objects/AzurePortWake.ts";
export { CommunityModelRateLimiter } from "./durable-objects/CommunityModelRateLimiter.ts";
export { GenerationCoordinatorV2 } from "./durable-objects/GenerationCoordinator.ts";
export { SandboxCapacity } from "./durable-objects/SandboxCapacity.ts";

const app = new Hono<Env>();

const PERMISSIVE_CORS_OPTIONS = {
    origin: "*",
    allowMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // Empty allowHeaders makes Hono reflect Access-Control-Request-Headers.
    allowHeaders: [],
    // Public API responses are bearer-token based, not credentialed cookies.
    exposeHeaders: ["*"],
    maxAge: 600,
};

/** Append X-Robots-Tag to prevent search engines from indexing API responses. */
function noIndex(response: Response): Response {
    const res = new Response(response.body, response);
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    return res;
}

function rewriteRequest(request: Request, url: URL): Request {
    return new Request(url.toString(), request);
}

function notFound(): Response {
    return noIndex(new Response("Not Found", { status: 404 }));
}

function robotsTxt(c: Context<Env>): Response {
    const origin = getPublicOrigin(c);
    return new Response(
        [
            "User-agent: *",
            "Allow: /docs",
            "Allow: /docs/llm.txt",
            "Disallow: /image/",
            "Disallow: /text/",
            "Disallow: /video/",
            "Disallow: /audio/",
            "Disallow: /embeddings/",
            "Disallow: /mcp/",
            "Disallow: /v1/",
            "Disallow: /api/",
            // https://contentsignals.org
            "Content-Signal: search=yes, ai-input=yes, ai-train=yes",
            "",
            `Sitemap: ${origin}/sitemap.xml`,
        ].join("\n"),
        { headers: { "Content-Type": "text/plain" } },
    );
}

/** Serve an XML sitemap of the docs home and every docs section (crawler discovery). */
function sitemapXml(c: Context<Env>): Response {
    const origin = getPublicOrigin(c);
    return new Response(
        [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
            ...docsPagePaths().map(
                (path) => `  <url>\n    <loc>${origin}${path}</loc>\n  </url>`,
            ),
            "</urlset>",
        ].join("\n"),
        {
            headers: {
                "Content-Type": "application/xml; charset=utf-8",
                "Cache-Control": "public, max-age=3600",
            },
        },
    );
}

function llmsTxt(c: Context<Env>): Response {
    const origin = getPublicOrigin(c);
    const enterOrigin = siblingOrigin(origin, "enter");
    return new Response(
        `# Pollinations

> Generate text, images, audio, video, 3D, and embeddings through the Pollinations API, CLI, or MCP server. Most API calls use a Pollinations key; a first image needs no account.

## First call, no account

- [Free image, no key and no sign-in](https://image.pollinations.ai/prompt/a%20cat%20in%20space?width=768&height=768): The Free API Classic route. One image per 45 seconds per IP, scaled to fit within a 768x768 area while preserving the requested aspect ratio, served by the sana model.

## Start here

- [Full docs in one file](${origin}/llms-full.txt): The API guide, CLI skill, and task recipes in a single request.
- [Polli CLI task recipes](${origin}/docs/polli-tasks.md): Connect OpenCode or generate an image, with a check for the first result.
- [Polli CLI agent skill](${origin}/docs/polli-skill.md): Commands, authentication, structured output, and common tasks.
- [Agent Skills index](${origin}/.well-known/agent-skills/index.json): Install the polli skill with any Agent Skills discovery client.
- [Direct REST API skill](${origin}/.well-known/agent-skills/pollinations-api/SKILL.md): Call the API with curl or fetch when the CLI cannot be installed.
- [Pollinations SDK skill](${origin}/.well-known/agent-skills/pollinations-sdk/SKILL.md): Use the official npm SDK from code with an API key.
- [Pollinations Pay skill](${origin}/.well-known/agent-skills/bring-your-own-pollen/SKILL.md): Let users authorize your app with OAuth PKCE, the fragment flow, or the device flow and spend from their own balance.
- [API catalog](${origin}/.well-known/api-catalog): RFC 9727 linkset pointing agents at the OpenAPI schema and the plain-text API guide.
- [API quick start and reference](${origin}/docs/llm.txt): Plain-text API reference and guides.
- [Interactive API docs](${origin}/docs): Browse endpoints and examples in a browser.
- [OpenAPI schema](${origin}/openapi.json): Current endpoints and request schemas.
- [Live model catalog](${origin}/models): Current model IDs and capabilities. Send \`Accept: text/markdown\` for the same list as one line per model.
- [MCP server catalog](${origin}/mcp): Agent tools and server URLs.
- [OAuth protected resource metadata](${origin}/.well-known/oauth-protected-resource): RFC 9728 pointer to the authorization server that issues API keys.
- [MCP AI Catalog](${origin}/.well-known/ai-catalog.json): SEP-2127 discovery of MCP Server Cards.

## Guides

- [Pollinations Pay](${origin}/docs/llm.txt?section=pollinations-pay): Let users pay from their own balance.
- [Publish an Agent](${origin}/docs/llm.txt?section=publish-an-agent): Publish a hosted agent.
- [Publish a Model](${origin}/docs/llm.txt?section=publish-a-model): Connect your model endpoint.
- [Sandboxes](${origin}/docs/llm.txt?section=sandboxes): Run code in a virtual machine.
- [Sites](${origin}/docs/llm.txt?section=sites): Host a static site at <name>.pollinations.app.
- [Coding Harnesses](${origin}/docs/llm.txt?section=coding-harnesses): Connect a coding assistant.
- [MCP Servers](${origin}/docs/llm.txt?section=mcp): Give agents access to tools.
- [CLI](${origin}/docs/llm.txt?section=cli): Use Pollinations from a terminal.

## Contribute

- [Quest contributor agent skill](${origin}/.well-known/agent-skills/quest-contributor/SKILL.md): Find a community quest, submit a PR, and claim what you earned in Quest balance.

## Account

- [Create a secret key](${enterOrigin}/keys): Sign in and manage keys.
- [Buy a prepaid key with USDC (x402)](${origin}/docs/llm.txt?section=x402): No account or sign-in; pay from $0.01 on Base.
- [Balance](${enterOrigin}/pollen): Check your available balance.
`,
        {
            headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "public, max-age=3600",
            },
        },
    );
}

async function fetchEnter(c: Context<Env>, url: URL): Promise<Response> {
    const response = await c.env.ENTER.fetch(rewriteRequest(c.req.raw, url));
    return noIndex(response);
}

function stripTrailingSlash(path: string): string {
    return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function isDocsPath(path: string): boolean {
    return (
        path === "/docs" ||
        path.startsWith("/docs/") ||
        path === "/openapi.json"
    );
}

function redirectLegacyDocs(c: Context<Env>): Response {
    const reqUrl = new URL(c.req.url);
    const publicOrigin = new URL(getPublicOrigin(c));
    const url = new URL(reqUrl.pathname + reqUrl.search, publicOrigin);
    url.pathname = url.pathname.replace(/^\/api\/docs(?=\/|$)/, "/docs");
    url.pathname = stripTrailingSlash(url.pathname);
    return c.redirect(url.toString(), 301);
}

app.use("*", cors(PERMISSIVE_CORS_OPTIONS))
    .use("*", requestId())
    .use("*", recordDenial)
    .use("*", nameD1Caller)
    .use("*", logger)
    .use("*", async (c, next) => {
        await next();
        if (c.env.ENVIRONMENT === "staging") {
            c.header("X-Robots-Tag", "noindex, nofollow");
        }
        if (c.res.status === 401) {
            const metadata = `${getPublicOrigin(c)}/.well-known/oauth-protected-resource`;
            const server = getMcpServerDefinition(
                c.req.path.replace(/^\/mcp\//, ""),
            );
            c.header(
                "WWW-Authenticate",
                server
                    ? `Bearer resource_metadata="${metadata}/mcp/${server.id}", scope="${getMcpOAuthScopes(server).join(" ")}"`
                    : `Bearer resource_metadata="${metadata}"`,
            );
        }
    })
    .use("*", agentDiscoveryLinks())
    .get("/robots.txt", (c) => robotsTxt(c))
    .get("/sitemap.xml", (c) => sitemapXml(c))
    .get("/llms.txt", (c) => llmsTxt(c))
    .get("/llms-full.txt", (c) =>
        c.text(LLMS_FULL_TEXT, 200, {
            "Cache-Control": "public, max-age=3600",
        }),
    )
    .get("/manifest.webmanifest", () => manifestResponse())
    .route("/.well-known", wellKnownRoutes)
    // Coordinator alarms run generations here, under the zone's timeout.
    .route(GENERATION_HANDOFF_PATH, generationHandoffRoutes)
    .get("/", async (c) => {
        c.header("Vary", "Accept", { append: true });
        if (acceptsMarkdown(c.req.header("accept") ?? "")) {
            // Cloudflare ignores Vary on cached responses: keep it private.
            return c.body(await llmsTxt(c).text(), 200, {
                "Content-Type": "text/markdown; charset=utf-8",
                "Cache-Control": "private, max-age=3600",
            });
        }
        return c.html(docsLandingHtml(c));
    })
    // Older apps loaded the drop-in Connect button from this path. Keep the
    // URL working by sending it to the pinned CDN bundle the docs use.
    .get("/connect.js", (c) =>
        c.redirect(
            "https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.41/dist/connect.js",
            302,
        ),
    )
    .get("/docs/", (c) => c.redirect(`${getPublicOrigin(c)}/docs`, 301))
    .all("/api/docs", redirectLegacyDocs)
    .all("/api/docs/", redirectLegacyDocs)
    .all("/api/docs/*", redirectLegacyDocs)
    .all("/api", () => notFound())
    .all("/api/*", () => notFound())
    // Account calls reach Enter's D1, so they share gen's edge limit: one IP
    // rotating made-up keys cannot turn into one D1 lookup per request.
    // Hono's "/account/*" also matches "/account".
    .use("/account/*", edgeRateLimit)
    .all("/account", (c) => fetchEnter(c, new URL(c.req.url)))
    .all("/account/", (c) => fetchEnter(c, new URL(c.req.url)))
    .all("/account/*", (c) => {
        const url = new URL(c.req.url);
        // URL parsing resolves dot segments, plain or percent-encoded, so
        // "/account/%2e%2e/x" would otherwise reach Enter's "/api/x".
        if (!url.pathname.startsWith("/account/")) return notFound();
        url.pathname = `/api${stripTrailingSlash(url.pathname)}`;
        return fetchEnter(c, url);
    })
    // The read-only quest catalog. Per-account quest rewards live under
    // /account/quests.
    .all("/quests/catalog", (c) => {
        if (c.req.method !== "GET" && c.req.method !== "HEAD") {
            return notFound();
        }
        const url = new URL(c.req.url);
        url.pathname = `/api${stripTrailingSlash(url.pathname)}`;
        return fetchEnter(c, url);
    })
    // Generation routes: docs, models, and media/text/audio/video APIs live at
    // the public gen origin without an internal /api prefix.
    .use("*", async (c, next) => {
        await next();
        if (!isDocsPath(c.req.path)) {
            c.header("X-Robots-Tag", "noindex, nofollow");
        }
    })
    .route("/docs", createDocsRoutes(app))
    .route("/v1/audio", audioRoutes)
    .route("/", stemSeparationRoutes)
    .route("/", mcpRoutes)
    // SEP-2127 Server Cards stay public: mcpRoutes' auth middleware matches
    // only the exact /mcp/:serverId path, while its /mcp/* edge rate limit
    // still runs first because the cards are mounted after it.
    .route("/", mcpCardRoutes)
    .route(E2B_PATH, e2bRoutes)
    // Conventional, discoverable alias for the merged OpenAPI spec. JSON-only;
    // the ?format=yaml passthrough stays on /docs/open-api/generate-schema.
    // Must be registered before the "/" proxy catch-all or it gets shadowed.
    .get("/openapi.json", async (c) => {
        const merged = await buildMergedOpenApiSpec(c, app);
        return c.json(merged);
    })
    .route("/", jobRoutes)
    .route("/", modelStatusRoutes)
    .route("/", modelStatsRoutes)
    .route("/", publicStatsRoutes)
    .route(
        "/",
        // The Messages route already counted this request against the edge
        // limits; counting its chat request too would halve them.
        createMessagesRoutes((request, c) =>
            app.fetch(
                request,
                {
                    ...c.env,
                    EDGE_RATE_LIMITER: undefined,
                    EDGE_IP_RATE_LIMITER: undefined,
                },
                c.executionCtx,
            ),
        ),
    )
    .route("/", proxyRoutes);

let methodRouter: PatternRouter<string> | undefined;

/** The methods some route serves at this path. */
function allowedMethods(path: string): Set<string> {
    if (!methodRouter) {
        methodRouter = new PatternRouter<string>();
        for (const route of app.routes) {
            if (route.method !== "ALL") {
                methodRouter.add("ALL", route.path, route.method);
            }
        }
    }
    const methods = new Set(
        methodRouter.match("GET", path)[0].map(([method]) => method),
    );
    if (methods.has("GET")) methods.add("HEAD");
    return methods;
}

app.notFound(async (c: Context<Env>) => {
    // Gen's icons and images in public/.
    if (c.req.method === "GET" || c.req.method === "HEAD") {
        const asset = await c.env.ASSETS.fetch(c.req.raw);
        if (asset.status !== 404) return asset;
    }
    // A known path called with the wrong method is a 405, not a 404
    // (RFC 9110 §15.5.6), so a GET probe of POST /v1/chat/completions
    // does not conclude the endpoint is missing.
    const allow = allowedMethods(c.req.path);
    if (allow.size > 0 && !allow.has(c.req.method)) {
        const response = await handleError(new HTTPException(405), c);
        response.headers.set("Allow", [...allow].join(", "));
        return response;
    }
    return handleError(new HTTPException(404), c);
});

app.onError(handleError);

export default {
    queue: ingestMediaReceipts,
    fetch: (request: Request, env, ctx) =>
        withD1Calls(
            "gen",
            env,
            ctx,
            () => ({ route_path: "", method: request.method }),
            () =>
                withD1DisconnectDeadline(request, () => {
                    // A port host belongs to a sandbox, a site's host to the site.
                    const port = sandboxPortHost(
                        env,
                        new URL(request.url).hostname,
                    );
                    if (port) {
                        return new Hono<Env>()
                            .use("*", edgeRateLimit)
                            .all("*", () => servePort(request, env, ctx, port))
                            .onError(handleError)
                            .fetch(request, env, ctx);
                    }
                    return (
                        serveSite(request, env) ?? app.fetch(request, env, ctx)
                    );
                }),
        ),
    scheduled: (controller, env, ctx) =>
        withD1Calls(
            "gen",
            env,
            ctx,
            () => ({ route_path: controller.cron, method: "CRON" }),
            () => runScheduled(controller, env, ctx),
        ),
} satisfies ExportedHandler<CloudflareBindings, MediaLibraryReceipt>;

async function runScheduled(
    controller: ScheduledController,
    env: CloudflareBindings,
    ctx: ExecutionContext,
): Promise<void> {
    if (controller.cron === "* * * * *") {
        // infra-watch reads the heartbeat's age to spot a failing refresh.
        await refreshCommunityCatalog(env).catch((error) => {
            console.error("Community model catalog refresh failed", error);
        });
        return;
    }
    ctx.waitUntil(
        checkGpuBackups(env, controller.scheduledTime).catch(() => {
            console.error("GPU backup health snapshot failed");
        }),
    );
    ctx.waitUntil(
        reportDubbingReview(env).catch((error) => {
            console.error("Dubbing review report failed", error);
        }),
    );
    if (isIsolatedStaging(env)) return keepSandboxes(env, ctx);
    ctx.waitUntil(
        cleanupDubs(env, controller.scheduledTime).catch(() => {
            console.error("Dubbing cleanup failed");
        }),
    );
    ctx.waitUntil(
        deleteLeftoverVoices(
            env.DASHSCOPE_API_KEY,
            controller.scheduledTime,
        ).catch((error) => {
            console.error("Leftover cloned voice cleanup failed", error);
        }),
    );
    // Every 5 minutes. The listing memory runs beside the sandbox work so
    // neither delays nor fails the other.
    ctx.waitUntil(
        updateHiddenCommunityModels(env).catch((error) => {
            console.error("Community listing memory update failed", error);
        }),
    );
    // Leases end only after the keeper has renewed the kept sandboxes;
    // catalog refreshes do not change their cadence. A failed keeper still
    // stops expired boxes: a lease outlives one run.
    try {
        await keepSandboxes(env, ctx);
    } finally {
        await stopExpiredAzureSandboxes(env);
    }
    await env.KV.put("heartbeat:sandbox-keeper", Date.now().toString());
}
