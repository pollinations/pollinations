import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { buildSync } from "esbuild";
import { loadEnv } from "vite";
import { configDefaults, defineConfig } from "vitest/config";
import { codeAgentSdk } from "../enter.pollinations.ai/scripts/code-agent-sdk.mjs";
import {
    COMPOSIO_TOOL_CALL_PRICE,
    MCP_SERVERS,
    type McpServerDefinition,
} from "../shared/registry/mcp.ts";

const genSrc = fileURLToPath(new URL("./src/", import.meta.url));
const sharedSrc = fileURLToPath(new URL("../shared/", import.meta.url));

const genAliases = [
    "content-filter.ts",
    "cache",
    "durable-objects/GenerationCoordinator.ts",
    "env.ts",
    "error.ts",
    "events.ts",
    "logger",
    "logger.ts",
    "middleware/agent-discovery.ts",
    "middleware/auth.ts",
    "middleware/balance.ts",
    "middleware/generation-cache.ts",
    "middleware/generation-deduplication.ts",
    "middleware/logger.ts",
    "middleware/media-cache.ts",
    "middleware/model.ts",
    "middleware/rate-limit-edge.ts",
    "middleware/safety.ts",
    "middleware/text-cache.ts",
    "middleware/track.ts",
    "middleware/validator.ts",
    "routes/generation-executor.ts",
    "schemas/embeddings.ts",
    "schemas/image.ts",
    "schemas/model3d.ts",
    "schemas/models.ts",
    "schemas/realtime.ts",
    "schemas/text.ts",
    "userImage.ts",
    "util",
    "util.ts",
    "utils/api-docs.ts",
    "utils/bedrock-guardrail.ts",
    "utils/execute-generation.ts",
    "utils/generation-access.ts",
    "utils/media-cache.ts",
    "utils/model-stats.ts",
    "utils/refusals.ts",
    "utils/safety-features.ts",
    "utils/text-cache.ts",
];

const resolve = {
    dedupe: ["hono", "hono-openapi"],
    alias: [
        ...genAliases.map((path) => ({
            find: `@/${path}`,
            replacement: `${genSrc}${path}`,
        })),
        {
            find: /^@\/embeddings\/(.*)$/,
            replacement: `${genSrc}embeddings/$1`,
        },
        {
            find: /^@\/text\/(.*)$/,
            replacement: `${genSrc}text/$1`,
        },
        {
            find: /^@\/image\/(.*)$/,
            replacement: `${genSrc}image/$1`,
        },
        {
            find: /^@\/model3d\/(.*)$/,
            replacement: `${genSrc}model3d/$1`,
        },
        {
            find: /^@shared\/(.*)$/,
            replacement: `${sharedSrc}$1`,
        },
        // piexif-ts package.json points "module"/"browser" at non-existent files;
        // pin resolution to the published UMD bundle that actually ships.
        { find: /^piexif-ts$/, replacement: "piexif-ts/dist/piexif.js" },
    ],
};

export default defineConfig(async ({ mode }) => {
    const migrationsPath = path.join(
        __dirname,
        "../enter.pollinations.ai/drizzle",
    );
    const migrations = await readD1Migrations(migrationsPath);
    const env = loadEnv(mode, process.cwd(), "");
    // Exercise the real media RPC service, with isolated local R2 storage.
    const mediaScript = buildSync({
        entryPoints: [
            path.join(
                __dirname,
                "../media.pollinations.ai/src/media-upload.ts",
            ),
        ],
        bundle: true,
        write: false,
        format: "esm",
        // node:async_hooks, for media's D1 call recording.
        external: ["cloudflare:workers", "node:*"],
        tsconfig: path.join(
            __dirname,
            "../media.pollinations.ai/tsconfig.json",
        ),
        footer: { js: "export default {};" },
    }).outputFiles[0].text;

    return {
        plugins: [
            codeAgentSdk(),
            cloudflareTest({
                wrangler: {
                    configPath: "./wrangler.toml",
                    environment: env.TEST_ENV || "test",
                },
                miniflare: {
                    workers: [
                        {
                            name: "media-test",
                            modules: true,
                            script: mediaScript,
                            compatibilityDate: "2025-11-12",
                            compatibilityFlags: ["nodejs_compat"],
                            r2Buckets: ["MEDIA_BUCKET"],
                            bindings: { MAX_FILE_SIZE: "104857600" },
                        },
                    ],
                    bindings: {
                        TEST_MIGRATIONS: migrations,
                        TEST_VCR_MODE: env.TEST_VCR_MODE || "replay-or-record",
                    },
                    // The media Worker's bucket, so each test can reset it.
                    r2Buckets: { TEST_MEDIA_BUCKET: "MEDIA_BUCKET" },
                    serviceBindings: {
                        ...Object.fromEntries(
                            MCP_SERVERS.filter(
                                (server: McpServerDefinition) =>
                                    server.billing === "downstream" &&
                                    server.forwardAuthorization !== true,
                            ).map(({ binding }) => [
                                binding,
                                async (request: Request) =>
                                    Response.json({
                                        pathname: new URL(request.url).pathname,
                                        authorization:
                                            request.headers.get(
                                                "authorization",
                                            ),
                                        cookie: request.headers.get("cookie"),
                                        payload: await request.json(),
                                    }),
                            ]),
                        ),
                        MEDIA: {
                            name: "media-test",
                            entrypoint: "MediaUpload",
                        },
                        ENTER: async (request: Request) => {
                            const url = new URL(request.url);
                            if (
                                url.pathname ===
                                "/api/docs/open-api/generate-schema"
                            ) {
                                return Response.json({
                                    openapi: "3.1.0",
                                    info: {
                                        title: "Enter",
                                        version: "0.0.0",
                                    },
                                    paths: {},
                                    components: {},
                                });
                            }
                            // Answers key creation with the request it
                            // got, so tests see what gen sent.
                            if (url.pathname === "/api/account/keys") {
                                return Response.json({
                                    id: "enter-stub-key",
                                    key: JSON.stringify({
                                        authorization:
                                            request.headers.get(
                                                "authorization",
                                            ),
                                        body: await request.json(),
                                    }),
                                });
                            }
                            return new Response("enter test stub");
                        },
                        POLLINATIONS_MCP: async (request: Request) => {
                            if (
                                !request.headers.has("authorization") ||
                                request.headers.has("cookie")
                            ) {
                                return new Response(
                                    "Caller authorization was not forwarded safely",
                                    { status: 500 },
                                );
                            }
                            const payload = (await request.json()) as {
                                jsonrpc: string;
                                id?: string | number;
                            };
                            return Response.json({
                                jsonrpc: payload.jsonrpc,
                                id: payload.id,
                                result: {
                                    content: [
                                        {
                                            type: "text",
                                            text: "pollinations proxied",
                                        },
                                    ],
                                },
                            });
                        },
                        POLLINATIONS_CODE_MCP: (request: Request) =>
                            Response.json({
                                authorization:
                                    request.headers.get("authorization"),
                            }),
                        ASK_JEV_MCP: async (request: Request) =>
                            Response.json({
                                pathname: new URL(request.url).pathname,
                                authorization:
                                    request.headers.get("authorization"),
                                cookie: request.headers.get("cookie"),
                                payload: await request.json(),
                            }),
                        MACHINES_MCP: async (request: Request) =>
                            Response.json({
                                pathname: new URL(request.url).pathname,
                                authorization:
                                    request.headers.get("authorization"),
                                cookie: request.headers.get("cookie"),
                                payload: await request.json(),
                            }),
                        FFMPEG_MCP: async (request: Request) => {
                            if (
                                request.headers.has("authorization") ||
                                request.headers.has("cookie")
                            ) {
                                return new Response(
                                    "Caller credentials reached MCP",
                                    { status: 500 },
                                );
                            }
                            const payload = (await request.json()) as {
                                jsonrpc: string;
                                id?: string | number;
                                method?: string;
                            };
                            const headers = new Headers({
                                "Content-Type": "application/json",
                            });
                            if (payload.method === "tools/call") {
                                headers.set("x-pollinations-mcp-cost", "0.25");
                                headers.set(
                                    "x-pollinations-mcp-tool",
                                    "runFfmpeg",
                                );
                                headers.set("x-pollinations-mcp-status", "200");
                                headers.set(
                                    "x-pollinations-mcp-adjustment-id",
                                    "cloudflare.container.basic_runtime.v1",
                                );
                                headers.set(
                                    "x-pollinations-mcp-adjustment-units",
                                    "1",
                                );
                            }
                            return Response.json(
                                {
                                    jsonrpc: payload.jsonrpc,
                                    id: payload.id,
                                    result: {
                                        content: [
                                            {
                                                type: "text",
                                                text: "ffmpeg proxied",
                                            },
                                        ],
                                    },
                                },
                                { headers },
                            );
                        },
                        // Reports browser time as the Visuals Worker does.
                        VISUALS_MCP: async (request: Request) => {
                            const payload = (await request.json()) as {
                                id?: string | number;
                            };
                            return Response.json(
                                {
                                    jsonrpc: "2.0",
                                    id: payload.id,
                                    result: {
                                        content: [
                                            {
                                                type: "text",
                                                text: "visuals proxied",
                                            },
                                        ],
                                    },
                                },
                                {
                                    headers: {
                                        "x-pollinations-mcp-cost": "0.125",
                                        "x-pollinations-mcp-tool":
                                            "renderChart",
                                        "x-pollinations-mcp-status": "200",
                                        "x-pollinations-mcp-adjustment-id":
                                            "cloudflare.browser_run.v1",
                                        "x-pollinations-mcp-adjustment-units":
                                            "4",
                                    },
                                },
                            );
                        },
                        // Reports browser time as the Scrape Worker does.
                        SCRAPE_MCP: async (request: Request) => {
                            const payload = (await request.json()) as {
                                id?: string | number;
                            };
                            return Response.json(
                                {
                                    jsonrpc: "2.0",
                                    id: payload.id,
                                    result: {
                                        content: [
                                            {
                                                type: "text",
                                                text: "scrape proxied",
                                            },
                                        ],
                                    },
                                },
                                {
                                    headers: {
                                        "x-pollinations-mcp-cost": "0",
                                        "x-pollinations-mcp-tool": "scrape",
                                        "x-pollinations-mcp-status": "200",
                                    },
                                },
                            );
                        },
                        REPO_MCP: async (request: Request) => {
                            const url = new URL(request.url);
                            if (
                                request.headers.has("authorization") ||
                                request.headers.has("x-api-key") ||
                                request.headers.has("cookie") ||
                                url.searchParams.has("key")
                            ) {
                                return new Response(
                                    "Caller credentials reached MCP",
                                    { status: 500 },
                                );
                            }
                            const payload = (await request.json()) as {
                                params?: { name?: string };
                            };
                            const headers = new Headers({
                                "Content-Type": "application/json",
                            });
                            if (payload.params?.name === "search_code") {
                                // The deployed Repo Worker reports 0.
                                headers.set("x-pollinations-mcp-cost", "0");
                                headers.set(
                                    "x-pollinations-mcp-tool",
                                    "search_code",
                                );
                                headers.set("x-pollinations-mcp-status", "200");
                                headers.set(
                                    "x-pollinations-mcp-adjustment-id",
                                    "repo.search.v1",
                                );
                                headers.set(
                                    "x-pollinations-mcp-adjustment-units",
                                    "1",
                                );
                            }
                            return new Response("{}", { headers });
                        },
                        EXA_MCP: async (request: Request) => {
                            if (
                                request.headers.has("authorization") ||
                                request.headers.has("cookie")
                            ) {
                                return new Response(
                                    "Caller credentials reached MCP",
                                    { status: 500 },
                                );
                            }
                            const payload = (await request.json()) as {
                                jsonrpc: string;
                                id?: string | number;
                                method?: string;
                                params?: {
                                    name?: string;
                                    arguments?: { urls?: string[] };
                                };
                            };
                            const headers = new Headers({
                                "Content-Type": "application/json",
                            });
                            if (payload.method === "tools/call") {
                                // Exa's list rates: a search, or a page each.
                                const pages =
                                    payload.params?.name === "web_fetch_exa"
                                        ? (payload.params.arguments?.urls
                                              ?.length ?? 0)
                                        : 0;
                                headers.set(
                                    "x-pollinations-mcp-cost",
                                    String(pages ? pages / 1000 : 0.007),
                                );
                                headers.set(
                                    "x-pollinations-mcp-tool",
                                    pages ? "web_fetch_exa" : "web_search_exa",
                                );
                                headers.set("x-pollinations-mcp-status", "200");
                                headers.set(
                                    "x-pollinations-mcp-adjustment-id",
                                    pages
                                        ? "exa.contents.text.v1"
                                        : "exa.search.v1",
                                );
                                headers.set(
                                    "x-pollinations-mcp-adjustment-units",
                                    String(pages || 1),
                                );
                                // A malformed receipt the deployed Worker must
                                // never send, to prove Gen refuses to bill it.
                                if (payload.params?.name === "broken") {
                                    headers.set(
                                        "x-pollinations-mcp-cost",
                                        "not-a-number",
                                    );
                                }
                            }
                            return Response.json(
                                {
                                    jsonrpc: payload.jsonrpc,
                                    id: payload.id,
                                    result: {
                                        content: [
                                            {
                                                type: "text",
                                                text: "exa proxied",
                                            },
                                        ],
                                    },
                                },
                                { headers },
                            );
                        },
                        COMPOSIO_MCP: async (request: Request) => {
                            if (
                                request.headers.has("authorization") ||
                                request.headers.has("cookie") ||
                                !request.headers.has("x-pollinations-user-id")
                            ) {
                                return new Response(
                                    "Caller identity was not forwarded safely",
                                    { status: 500 },
                                );
                            }
                            const payload = (await request.json()) as {
                                jsonrpc: string;
                                id?: string | number;
                                method?: string;
                                params?: {
                                    name?: string;
                                    arguments?: { tools?: unknown[] };
                                };
                            };
                            const identity = request.headers.get(
                                "x-pollinations-user-id",
                            );
                            // The deployed Worker's receipt: one unit per
                            // action in a multi-execute call, none otherwise.
                            const headers = new Headers();
                            if (payload.method === "tools/call") {
                                const tool = payload.params?.name ?? "";
                                const actions =
                                    payload.params?.arguments?.tools;
                                const units =
                                    tool === "COMPOSIO_MULTI_EXECUTE_TOOL"
                                        ? Math.max(1, actions?.length ?? 1)
                                        : 0;
                                headers.set(
                                    "x-pollinations-mcp-cost",
                                    String(units * COMPOSIO_TOOL_CALL_PRICE),
                                );
                                headers.set("x-pollinations-mcp-tool", tool);
                                headers.set("x-pollinations-mcp-status", "200");
                                headers.set(
                                    "x-pollinations-mcp-adjustment-id",
                                    "composio.tool_call.v1",
                                );
                                headers.set(
                                    "x-pollinations-mcp-adjustment-units",
                                    String(units),
                                );
                            }
                            return Response.json(
                                {
                                    jsonrpc: payload.jsonrpc,
                                    id: payload.id,
                                    result: {
                                        content: [
                                            {
                                                type: "text",
                                                text: identity,
                                            },
                                        ],
                                    },
                                },
                                { headers },
                            );
                        },
                        COMPUTER_MCP: async (request: Request) => {
                            if (
                                request.headers.has("authorization") ||
                                request.headers.has("cookie") ||
                                !request.headers.has("x-pollinations-user-id")
                            ) {
                                return new Response(
                                    "Caller identity was not forwarded safely",
                                    { status: 500 },
                                );
                            }
                            const payload = (await request.json()) as {
                                jsonrpc: string;
                                id?: string | number;
                                method?: string;
                            };
                            const headers = new Headers();
                            if (payload.method === "tools/call") {
                                headers.set(
                                    "x-pollinations-mcp-cost",
                                    "0.0002",
                                );
                                headers.set("x-pollinations-mcp-tool", "bash");
                                headers.set("x-pollinations-mcp-status", "200");
                                headers.set(
                                    "x-pollinations-mcp-adjustment-id",
                                    "computer.tool_call.v1",
                                );
                                headers.set(
                                    "x-pollinations-mcp-adjustment-units",
                                    "1",
                                );
                            }
                            return Response.json(
                                {
                                    jsonrpc: payload.jsonrpc,
                                    id: payload.id,
                                    result: {
                                        content: [
                                            {
                                                type: "text",
                                                text: `computer:${request.headers.get("x-pollinations-user-id")}:${request.headers.get("x-pollinations-user-github")}`,
                                            },
                                        ],
                                    },
                                },
                                { headers },
                            );
                        },
                    },
                },
            }),
        ],
        resolve,
        test: {
            // Prebundle the browser build so Workerd can load the URL reader.
            deps: {
                optimizer: { ssr: { include: ["mediabunny"], enabled: true } },
            },
            // Vitest's console interception can deadlock the Workers pool when a
            // handler logs during a file's last RPC (cloudflare/workers-sdk#15719).
            disableConsoleIntercept: true,
            globalSetup: ["./test/setup/snapshot-server.ts"],
            setupFiles: [
                "./test/setup/apply-migrations.ts",
                "./test/setup/public-tinybird-pipes.ts",
            ],
            exclude: [...configDefaults.exclude],
        },
    };
});
