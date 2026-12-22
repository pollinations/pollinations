import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getTextModelsInfo } from "@shared/registry/model-info.ts";
import { test as fixtureTest } from "@shared/test/fixtures/index.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GenerationJob } from "@/middleware/generation-deduplication.ts";
import worker from "../src/index.ts";
import googleCloudAuth from "../src/text/auth/googleCloudAuth.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const TRANSCRIPTION_MODEL_IDS = [
    "openai/whisper-large-v3",
    "openai/gpt-transcribe",
    "elevenlabs/scribe-v2",
    "assemblyai/universal-2",
    "assemblyai/universal-3.5-pro",
] as const;

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

function envWithEnter(
    fetch: Fetcher["fetch"] = async () => new Response("enter"),
): CloudflareBindings {
    return {
        ASSETS: {
            fetch: async () => new Response("Not Found", { status: 404 }),
        } as unknown as Fetcher,
        ENTER: { fetch } as unknown as Fetcher,
        TINYBIRD_GEN_STATS_READ_TOKEN: env.TINYBIRD_GEN_STATS_READ_TOKEN,
        ENVIRONMENT: "test",
        LOG_LEVEL: "debug",
        LOG_FORMAT: "text",
    } as CloudflareBindings;
}

async function fetchWorker(
    path: string,
    env = envWithEnter(),
    init: RequestInit = {},
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://staging.gen.pollinations.ai${path}`, init),
        env,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

async function optionsWorker(
    path: string,
    headers: Record<string, string>,
    env = envWithEnter(),
): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://staging.gen.pollinations.ai${path}`, {
            method: "OPTIONS",
            headers,
        }),
        env,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

describe("gen worker routing", () => {
    it("redirects the old Connect script URL to the pinned CDN bundle", async () => {
        const response = await fetchWorker("/connect.js");
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(
            "https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.41/dist/connect.js",
        );
    });

    it("returns 401 for unauthenticated generation cache misses", async () => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/image/unauthenticated-cache-miss?model=zimage",
            ),
            env,
            ctx,
        );

        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toBe(
            'Bearer resource_metadata="https://staging.gen.pollinations.ai/.well-known/oauth-protected-resource"',
        );
        await expect(response.json()).resolves.toMatchObject({
            error: {
                code: "UNAUTHORIZED",
                message:
                    "A valid API key is required. Get one at https://enter.pollinations.ai/keys, or buy one with USDC (x402) at https://enter.pollinations.ai/api/x402/keys. From a terminal, run `npx @pollinations/cli auth login --no-browser` and have the user approve the link it prints",
            },
        });
        await waitOnExecutionContext(ctx);
    });

    it("returns the same 401 message for an invalid API key", async () => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/image/invalid-key-cache-miss?model=zimage",
                {
                    headers: {
                        Authorization:
                            "Bearer sk_notARealKey1234567890123456789",
                    },
                },
            ),
            env,
            ctx,
        );

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                code: "UNAUTHORIZED",
                message:
                    "A valid API key is required. Get one at https://enter.pollinations.ai/keys, or buy one with USDC (x402) at https://enter.pollinations.ai/api/x402/keys. From a terminal, run `npx @pollinations/cli auth login --no-browser` and have the user approve the link it prints",
            },
        });
        await waitOnExecutionContext(ctx);
    });

    it("lists registered GPU workers only with the GPU token", async () => {
        const gpuAuth = { authorization: `Bearer ${env.PLN_GPU_TOKEN}` };
        const registered = await fetchWorker("/register", env, {
            method: "POST",
            headers: { ...gpuAuth, "content-type": "application/json" },
            body: JSON.stringify({ url: "https://worker.test", type: "flux" }),
        });
        expect(registered.status).toBe(200);

        const anonymous = await fetchWorker("/register", env);
        expect(anonymous.status).toBe(401);
        await expect(anonymous.json()).resolves.toEqual({
            success: false,
            message: "Unauthorized",
        });

        const listed = await fetchWorker("/register", env, {
            headers: gpuAuth,
        });
        expect(listed.status).toBe(200);
        await expect(listed.json()).resolves.toContainEqual(
            expect.objectContaining({
                type: "flux",
                url: "https://worker.test",
            }),
        );
    });

    it("rejects incomplete or mistyped tunnel health reports", async () => {
        const report = {
            url: "https://dreamshaper-backend.test",
            type: "sana",
            directUrl: "https://dreamshaper-backup.test",
        };
        for (const body of [
            report,
            { ...report, tunnelHealthy: "false" },
            { ...report, type: "unknown", tunnelHealthy: false },
            { ...report, directUrl: 42, tunnelHealthy: false },
        ]) {
            const response = await fetchWorker("/register", env, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${env.PLN_GPU_TOKEN}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });
            expect(response.status).toBe(400);
        }
    });

    it("accepts either GPU token during a rotation", async () => {
        const rotating = { ...env, PLN_GPU_TOKEN: "new-token, old-token, " };
        const status = async (token: string) =>
            (
                await fetchWorker("/register", rotating, {
                    headers: { authorization: `Bearer ${token}` },
                })
            ).status;

        expect(await status("new-token")).toBe(200);
        expect(await status("old-token")).toBe(200);
        expect(await status("new-token, old-token")).toBe(401);
        expect(await status(env.PLN_GPU_TOKEN)).toBe(401);

        const blank = await fetchWorker("/register", rotating, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: "https://worker.test", token: " " }),
        });
        expect(blank.status).toBe(401);
    });

    it("accepts a 28 MiB inline-image chat body before authentication", async () => {
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:image/png;base64,${"A".repeat(28 * 1024 * 1024)}`,
                            },
                        },
                    ],
                },
            ],
        });
        const response = await fetchWorker("/v1/chat/completions", env, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
        });

        expect(response.status).toBe(401);
    });

    it("reports the compact-body limit for oversized chat bodies", async () => {
        const body = JSON.stringify({
            model: "openai/gpt-5-nano",
            messages: [{ role: "user", content: "A".repeat(33 * 1024 * 1024) }],
        });
        const response = await fetchWorker("/v1/chat/completions", env, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": String(body.length),
            },
            body,
        });

        expect(response.status).toBe(413);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message: expect.stringContaining(
                    "Request body exceeds the 16 MiB limit after media offload.",
                ),
            },
        });
    });

    // These routes read the body before authentication, so an anonymous
    // caller must not be able to make the isolate buffer an oversized one.
    // Each refusal says what to do instead.
    it.for([
        ["/v1/audio/voice-changer", 51 * 1024 * 1024, "compress the file"],
        ["/v1/audio/voice-isolator", 51 * 1024 * 1024, "compress the file"],
        ["/v1/audio/speech", 1024 * 1024, "polli upload"],
        ["/v1/audio/speech/with-timestamps", 1024 * 1024, "polli upload"],
        ["/alpha/audio/stem-separation", 51 * 1024 * 1024, "compress the file"],
        ["/v1/images/edits", 32 * 1024 * 1024, "polli upload"],
        ["/v1/images/generations", 32 * 1024 * 1024, "polli upload"],
        ["/3d/cube", 1024 * 1024, "polli upload"],
        ["/register", 64 * 1024, "Send only the url and type fields"],
    ] as const)(
        "refuses an oversized anonymous body on %s",
        async ([path, limit, hint]) => {
            const post = (length: number) =>
                fetchWorker(path, env, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Content-Length": String(length),
                    },
                    body: "{",
                });

            expect((await post(limit)).status).not.toBe(413);
            const refused = await post(limit + 1);
            expect(refused.status).toBe(413);
            expect(await refused.text()).toContain(hint);
        },
    );

    it("refuses an oversized upload streamed without Content-Length", async () => {
        const response = await fetchWorker("/v1/images/edits", env, {
            method: "POST",
            headers: { "Content-Type": "multipart/form-data; boundary=x" },
            body: new Blob([new Uint8Array(32 * 1024 * 1024 + 1)]).stream(),
        });

        expect(response.status).toBe(413);
    });

    it("serves root metadata for social previews", async () => {
        const response = await fetchWorker("/");

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toContain("text/html");
        expect(response.headers.get("X-Robots-Tag")).toBeNull();

        const html = await response.text();
        expect(html).toContain(
            "<title>AI API Docs for Images, Text, Video and Audio | pollinations.ai</title>",
        );
        expect(html).toContain('http-equiv="refresh" content="0;url=/docs"');
        expect(html).toContain(
            'property="og:image" content="https://staging.gen.pollinations.ai/og-image.png"',
        );
        expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    });

    it.each(["/", "/docs", "/docs/llm.txt", "/llms.txt", "/sitemap.xml"])(
        "excludes staging %s from indexing while keeping production indexable",
        async (path) => {
            for (const environment of ["staging", "production"] as const) {
                const response = await fetchWorker(path, {
                    ...envWithEnter(),
                    ENVIRONMENT: environment,
                });

                expect(response.status).toBe(200);
                expect(response.headers.get("X-Robots-Tag")).toBe(
                    environment === "staging" ? "noindex, nofollow" : null,
                );
            }
        },
    );

    it("serves gen's icons after the routes", async () => {
        // Like Cloudflare's asset server: 405 for methods other than GET/HEAD.
        const ASSETS = {
            fetch: async (request: Request) =>
                request.method !== "GET" && request.method !== "HEAD"
                    ? new Response("Method Not Allowed", { status: 405 })
                    : new URL(request.url).pathname === "/favicon.ico"
                      ? new Response("icon")
                      : new Response("missing", { status: 404 }),
        } as unknown as Fetcher;
        const env = { ...envWithEnter(), ASSETS };

        expect(await (await fetchWorker("/favicon.ico", env)).text()).toBe(
            "icon",
        );
        expect((await fetchWorker("/missing.png", env)).status).toBe(404);
        const post = await fetchWorker("/v1/chat/completion", env, {
            method: "POST",
        });
        expect(post.status).toBe(404);
    });

    it("answers 405 with Allow for a known path called with the wrong method", async () => {
        for (const [path, method, allow] of [
            ["/v1/chat/completions", "GET", "POST"],
            ["/v1/images/generations", "DELETE", "POST"],
            ["/v1/models", "POST", "GET, HEAD"],
            ["/image/a%20cat", "POST", "GET, HEAD"],
        ]) {
            const response = await fetchWorker(path, envWithEnter(), {
                method,
            });
            expect(response.status, `${method} ${path}`).toBe(405);
            expect(response.headers.get("Allow")).toBe(allow);
            const body = (await response.json()) as {
                error: { code: string };
            };
            expect(body.error.code).toBe("METHOD_NOT_ALLOWED");
        }

        expect((await fetchWorker("/v1/no-such-endpoint")).status).toBe(404);
    });

    it("serves the docs web app manifest", async () => {
        const response = await fetchWorker("/manifest.webmanifest");

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toContain(
            "application/manifest+json",
        );

        const manifest = (await response.json()) as {
            name: string;
            short_name: string;
            start_url: string;
            icons: { src: string; purpose?: string }[];
        };
        expect(manifest).toMatchObject({
            name: "AI API Docs for Images, Text, Video and Audio | pollinations.ai",
            short_name: "Docs",
            start_url: "/docs",
        });
        expect(manifest.icons).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    src: "/icon-maskable-512.png",
                    purpose: "maskable",
                }),
            ]),
        );
    });

    it("accepts docs with a trailing slash", async () => {
        const response = await fetchWorker("/docs/");

        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe(
            "https://staging.gen.pollinations.ai/docs",
        );
    });

    it("redirects legacy /api/docs paths to gen docs", async () => {
        const response = await fetchWorker(
            "/api/docs/open-api/generate-schema?format=json",
        );

        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe(
            "https://staging.gen.pollinations.ai/docs/open-api/generate-schema?format=json",
        );
    });

    it("does not treat /api/docssomething as a docs alias", async () => {
        const response = await fetchWorker("/api/docssomething");

        expect(response.status).toBe(404);
        expect(response.headers.get("Location")).toBeNull();
    });

    it("allows permissive CORS preflights for public API routes", async () => {
        const response = await optionsWorker("/v1/chat/completions", {
            Origin: "https://example.com",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers":
                "Authorization, Content-Type, X-Pollinations-Test",
        });

        expect(response.status).toBe(204);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect(response.headers.get("Access-Control-Allow-Methods")).toContain(
            "PATCH",
        );
        expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
            "Authorization,Content-Type,X-Pollinations-Test",
        );
        expect(response.headers.get("Access-Control-Expose-Headers")).toBe("*");
    });

    it("serves robots.txt locally", async () => {
        const response = await fetchWorker("/robots.txt");

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("text/plain");
        const body = await response.text();
        expect(body).toContain("Disallow: /api/");
        expect(body).toContain(
            "Content-Signal: search=yes, ai-input=yes, ai-train=yes",
        );
        expect(body).toContain(
            "Sitemap: https://staging.gen.pollinations.ai/sitemap.xml",
        );
    });

    it("lists the docs home and every docs section in the sitemap", async () => {
        const response = await fetchWorker("/sitemap.xml");

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe(
            "application/xml; charset=utf-8",
        );
        expect(response.headers.get("Cache-Control")).toBe(
            "public, max-age=3600",
        );
        expect(response.headers.get("X-Robots-Tag")).toBeNull();
        const body = await response.text();
        expect(body).toContain(
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        );
        const locs = [...body.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
            (match) => match[1],
        );
        expect(locs[0]).toBe("https://staging.gen.pollinations.ai/docs");
        expect(locs).toContain(
            "https://staging.gen.pollinations.ai/docs/tag/pollinations-pay",
        );
        expect(locs).toContain(
            "https://staging.gen.pollinations.ai/docs/tag/image",
        );
    });

    it("serves llms-full.txt with the full guide and CLI skill in one file", async () => {
        const response = await fetchWorker("/llms-full.txt");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toContain("text/plain");
        expect(response.headers.get("X-Robots-Tag")).toBeNull();
        const body = await response.text();
        expect(body.startsWith("# Pollinations\n")).toBe(true);
        expect(body).toContain(
            await (await fetchWorker("/docs/llm.txt")).text(),
        );
        expect(body).toContain("\n## Polli CLI Skill\n");
        expect(body).toContain("\n## Polli CLI Tasks\n");
        expect(body).not.toContain("allowed-tools:");

        const llms = await fetchWorker("/llms.txt");
        expect(await llms.text()).toContain("/llms-full.txt");
    });

    it.each([
        ["https://gen.pollinations.ai", "https://enter.pollinations.ai"],
        ["https://gen.pollinations.dev", "https://enter.pollinations.dev"],
        [
            "https://dev.gen.pollinations.ai",
            "https://dev.enter.pollinations.ai",
        ],
    ])(
        "keeps agent index account links on the same tier as %s",
        async (origin, enterOrigin) => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(`${origin}/llms.txt`),
                envWithEnter(),
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(200);
            const body = await response.text();
            expect(body).toContain(
                `[Create a secret key](${enterOrigin}/keys)`,
            );
            expect(body).toContain(`[Balance](${enterOrigin}/pollen)`);
            expect(body).toContain(`[OpenAPI schema](${origin}/openapi.json)`);
        },
    );

    it("serves an agent index with reachable plain-text CLI and API guides", async () => {
        const index = await fetchWorker("/llms.txt");
        expect(index.status).toBe(200);
        expect(index.headers.get("Content-Type")).toContain("text/plain");
        expect(index.headers.get("X-Robots-Tag")).toBeNull();
        const body = await index.text();

        for (const path of [
            "/docs/polli-skill.md",
            "/docs/polli-tasks.md",
            "/docs/llm.txt",
            "/docs/llm.txt?section=pollinations-pay",
            "/docs/llm.txt?section=publish-an-agent",
            "/docs/llm.txt?section=publish-a-model",
            "/docs/llm.txt?section=sandboxes",
            "/docs/llm.txt?section=sites",
            "/docs/llm.txt?section=coding-harnesses",
            "/docs/llm.txt?section=mcp",
            "/docs/llm.txt?section=cli",
            "/docs/llm.txt?section=x402",
        ]) {
            expect(body).toContain(path);
            const response = await fetchWorker(path);
            expect(response.status).toBe(200);
            expect(response.headers.get("Content-Type")).toContain(
                "text/plain",
            );
            expect(await response.text()).not.toContain("<html");
        }
    });

    it("publishes agent skills through Agent Skills well-known discovery", async () => {
        const index = await fetchWorker("/.well-known/agent-skills/index.json");
        expect(index.status).toBe(200);
        expect(index.headers.get("Content-Type")).toContain("application/json");
        expect(index.headers.get("Access-Control-Allow-Origin")).toBe("*");
        const body = (await index.json()) as {
            $schema: string;
            skills: {
                name: string;
                type: string;
                description: string;
                url: string;
                digest: string;
            }[];
        };
        expect(body.$schema).toBe(
            "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        );
        expect(body.skills.map((s) => s.name)).toEqual([
            "polli",
            "pollinations-api",
            "bring-your-own-pollen",
            "quest-contributor",
            "pollinations-sdk",
        ]);
        const [polli, apiSkill, byopSkill] = body.skills;
        expect(polli.description).toMatch(/^Generate images/);
        expect(apiSkill.description).toMatch(/without installing/);
        expect(byopSkill.description).toMatch(/Pollinations Pay/);
        expect(
            body.skills.find((skill) => skill.name === "pollinations-sdk")
                ?.description,
        ).toMatch(/npm package/);

        for (const skill of body.skills) {
            expect(skill.type).toBe("skill-md");
            expect(skill.url).toBe(
                `/.well-known/agent-skills/${skill.name}/SKILL.md`,
            );
            expect(skill.description.length).toBeGreaterThan(0);
            const skillFile = await fetchWorker(skill.url);
            expect(skillFile.status).toBe(200);
            expect(skillFile.headers.get("Content-Type")).toContain(
                "text/markdown",
            );
            expect(skillFile.headers.get("Cache-Control")).toBe(
                "public, max-age=3600",
            );
            const bytes = new Uint8Array(await skillFile.arrayBuffer());
            // Accept CRLF checkouts: git's default core.autocrlf on Windows
            // gives the bundled bytes CRLF endings; the contract is that the
            // served file starts with the frontmatter that names the skill.
            expect(new TextDecoder().decode(bytes)).toMatch(
                new RegExp(`^---\\r?\\nname: ${skill.name}\\r?\\n`),
            );
            const hash = await crypto.subtle.digest("SHA-256", bytes);
            const hex = [...new Uint8Array(hash)]
                .map((byte) => byte.toString(16).padStart(2, "0"))
                .join("");
            expect(skill.digest).toBe(`sha256:${hex}`);
        }

        const missing = await fetchWorker(
            "/.well-known/agent-skills/no-such-skill/SKILL.md",
        );
        expect(missing.status).toBe(404);

        const llms = await (await fetchWorker("/llms.txt")).text();
        for (const path of [
            "index.json",
            "pollinations-api/SKILL.md",
            "pollinations-sdk/SKILL.md",
            "bring-your-own-pollen/SKILL.md",
            "quest-contributor/SKILL.md",
        ]) {
            expect(llms).toContain(`/.well-known/agent-skills/${path}`);
        }
    });

    it("points agents at a first call that needs no account", async () => {
        // The published skill promised a keyless image on gen.pollinations.ai.
        // A fresh prompt there needs a key, so an agent following the skill
        // got a 401 on its first call. These documents must point at the Free
        // API Classic route, which answers without one.
        const classicRoute = "https://image.pollinations.ai/prompt/";
        const llms = await (await fetchWorker("/llms.txt")).text();
        expect(llms).toContain(classicRoute);
        const skill = await fetchWorker(
            "/.well-known/agent-skills/pollinations-api/SKILL.md",
        );
        expect(await skill.text()).toContain(classicRoute);
        const quickStart = await (await fetchWorker("/docs/llm.txt")).text();
        expect(quickStart).toContain(classicRoute);
    });

    it("publishes an RFC 9727 API catalog and links it from llms.txt", async () => {
        const catalog = await fetchWorker("/.well-known/api-catalog");
        expect(catalog.status).toBe(200);
        expect(catalog.headers.get("Content-Type")).toContain(
            "application/linkset+json",
        );
        const body = (await catalog.json()) as {
            linkset: {
                anchor: string;
                "service-desc": { href: string; type: string }[];
                "service-doc": { href: string; type: string }[];
            }[];
        };
        expect(body.linkset).toHaveLength(1);
        const [linkset] = body.linkset;
        // The origin follows the serving host (the test worker serves staging).
        const origin = "https://staging.gen.pollinations.ai";
        expect(linkset.anchor).toBe(origin);
        expect(linkset["service-desc"]).toEqual([
            { href: `${origin}/openapi.json`, type: "application/json" },
        ]);
        expect(linkset["service-doc"]).toEqual([
            { href: `${origin}/docs/llm.txt`, type: "text/plain" },
        ]);
        expect(catalog.headers.get("Cache-Control")).toBe(
            "public, max-age=3600",
        );
        expect(catalog.headers.get("Access-Control-Allow-Origin")).toBe("*");

        const head = await fetchWorker(
            "/.well-known/api-catalog",
            envWithEnter(),
            { method: "HEAD" },
        );
        expect(head.status).toBe(200);
        expect(head.headers.get("Link")).toBe(
            `<${origin}/.well-known/api-catalog>; rel="api-catalog"`,
        );

        const llms = await fetchWorker("/llms.txt");
        expect(await llms.text()).toContain("/.well-known/api-catalog");
    });

    it("serves Markdown at the docs landing for agents that ask for it", async () => {
        const agentHome = await fetchWorker("/", envWithEnter(), {
            headers: { Accept: "text/markdown" },
        });
        expect(agentHome.status).toBe(200);
        expect(agentHome.headers.get("Content-Type")).toBe(
            "text/markdown; charset=utf-8",
        );
        expect(agentHome.headers.get("Vary")).toBe("Accept");
        expect(await agentHome.text()).toMatch(/^# Pollinations\n/);

        const caseInsensitive = await fetchWorker("/", envWithEnter(), {
            headers: { Accept: "Text/Markdown" },
        });
        expect(caseInsensitive.headers.get("Content-Type")).toBe(
            "text/markdown; charset=utf-8",
        );

        const rejectedMarkdown = await fetchWorker("/", envWithEnter(), {
            headers: { Accept: "text/html, text/markdown;q=0" },
        });
        expect(rejectedMarkdown.headers.get("Content-Type")).toContain(
            "text/html",
        );

        const htmlPreferred = await fetchWorker("/", envWithEnter(), {
            headers: { Accept: "text/markdown;q=0.1, text/html;q=0.9" },
        });
        expect(htmlPreferred.headers.get("Content-Type")).toContain(
            "text/html",
        );

        const markdownPreferred = await fetchWorker("/docs", envWithEnter(), {
            headers: { Accept: "text/markdown;q=0.9, text/html;q=0.1" },
        });
        expect(markdownPreferred.headers.get("Content-Type")).toBe(
            "text/markdown; charset=utf-8",
        );

        const browserHome = await fetchWorker("/", envWithEnter(), {
            headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        });
        expect(browserHome.headers.get("Content-Type")).toContain("text/html");
        expect(browserHome.headers.get("Vary")).toBe("Accept");
    });

    it("does not expose /api routes on gen", async () => {
        const response = await fetchWorker("/api/generate/v1/chat/completions");

        expect(response.status).toBe(404);
        expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });

    it("proxies public account api routes to enter", async () => {
        let proxiedUrl: string | undefined;
        const env = envWithEnter(async (request) => {
            proxiedUrl = new Request(request).url;
            return new Response("account");
        });

        const response = await fetchWorker("/account/keys?limit=10", env);

        expect(response.status).toBe(200);
        expect(proxiedUrl).toBe(
            "https://staging.gen.pollinations.ai/api/account/keys?limit=10",
        );
        expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });

    it("keeps account paths inside /account", async () => {
        let proxiedUrl: string | undefined;
        const env = envWithEnter(async (request) => {
            proxiedUrl = new Request(request).url;
            return new Response("enter");
        });

        for (const path of [
            "/account/%2e%2e/x402/keys",
            "/account/%2E%2E/x402/keys",
            "/account/.%2e/x402/keys",
            "/account/../x402/keys",
        ]) {
            // Cloudflare passes the path as sent; new Request() would resolve
            // the dot segments before the worker sees them.
            const request = new Request(
                "https://staging.gen.pollinations.ai/account/x",
            );
            Object.defineProperty(request, "url", {
                value: `https://staging.gen.pollinations.ai${path}`,
            });
            const ctx = createExecutionContext();
            const response = await worker.fetch(request, env, ctx);
            await waitOnExecutionContext(ctx);
            expect(response.status, path).toBe(404);
        }
        expect(proxiedUrl).toBeUndefined();
    });

    it("forwards account root to enter unchanged", async () => {
        let proxiedUrl: string | undefined;
        const env = envWithEnter(async (request) => {
            proxiedUrl = new Request(request).url;
            return new Response("account-ui");
        });

        const response = await fetchWorker("/account", env);

        expect(response.status).toBe(200);
        expect(proxiedUrl).toBe("https://staging.gen.pollinations.ai/account");
        expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });

    it("forwards account root with a trailing slash to enter unchanged", async () => {
        let proxiedUrl: string | undefined;
        const env = envWithEnter(async (request) => {
            proxiedUrl = new Request(request).url;
            return new Response("account-ui");
        });

        const response = await fetchWorker("/account/", env);

        expect(response.status).toBe(200);
        expect(proxiedUrl).toBe("https://staging.gen.pollinations.ai/account/");
        expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });

    it("proxies only the public quest catalog to enter", async () => {
        let proxiedUrl: string | undefined;
        const env = envWithEnter(async (request) => {
            proxiedUrl = new Request(request).url;
            return Response.json({ quests: [] });
        });

        const response = await fetchWorker("/quests/catalog", env);

        expect(response.status).toBe(200);
        expect(proxiedUrl).toBe(
            "https://staging.gen.pollinations.ai/api/quests/catalog",
        );
        expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });

    it("does not proxy dashboard quest actions on gen", async () => {
        let proxied = false;
        const env = envWithEnter(async () => {
            proxied = true;
            return new Response("unexpected");
        });

        const response = await fetchWorker("/quests/rewards", env);

        expect(response.status).toBe(404);
        expect(proxied).toBe(false);
    });

    it("routes docs through the generation app without noindex", async () => {
        const response = await fetchWorker("/docs/llm.txt", envWithEnter());

        expect(response.status).toBe(200);
        expect(response.headers.get("X-Robots-Tag")).toBeNull();
    });

    it.each([
        "/models",
        "/text/models",
        "/image/models",
        "/video/models",
        "/audio/models",
        "/embeddings/models",
    ] as const)("routes public model path %s through gen", async (path) => {
        const response = await fetchWorker(path, envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as unknown[];
        expect(models).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: expect.any(String) }),
            ]),
        );
    });

    it("returns only video models on /video/models", async () => {
        const response = await fetchWorker("/video/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as { category?: string }[];
        expect(models.length).toBeGreaterThan(0);
        expect(models.every((m) => m.category === "video")).toBe(true);
    });

    it("keeps the hidden DreamShaper out of /image/models", async () => {
        const response = await fetchWorker("/image/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as { name: string }[];
        expect(models.map((model) => model.name)).not.toContain(
            "lykon/dreamshaper-8-lcm",
        );
    });

    it("lists Recraft vector with aliases, modalities, and flat pricing", async () => {
        const response = await fetchWorker("/image/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            name: string;
            aliases?: string[];
            input_modalities?: string[];
            output_modalities?: string[];
            pricing: Record<string, string>;
        }[];
        expect(
            models.find(
                (model) => model.name === "recraft/recraft-v4.1-vector",
            ),
        ).toMatchObject({
            name: "recraft/recraft-v4.1-vector",
            aliases: [
                "recraft-vector",
                "recraft-svg",
                "recraft-v4.1-svg",
                "recraft-v4.1-vector",
            ],
            input_modalities: ["text", "image"],
            output_modalities: ["image"],
            pricing: {
                completionImageTokens: "0.0844",
                currency: "pollen",
            },
        });
    });

    it("serves OpenAI-compatible models without auth", async () => {
        const response = await fetchWorker("/v1/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            object: string;
            data: {
                id: string;
                supported_endpoints?: string[];
                input_modalities?: string[];
                output_modalities?: string[];
            }[];
        };
        expect(models.object).toBe("list");
        const textModel = models.data.find((model) =>
            model.supported_endpoints?.includes("/v1/chat/completions"),
        );
        const imageModel = models.data.find((model) =>
            model.supported_endpoints?.includes("/v1/images/generations"),
        );
        const audioModel = models.data.find((model) =>
            model.supported_endpoints?.includes("/audio/{text}"),
        );
        const embeddingModel = models.data.find((model) =>
            model.supported_endpoints?.includes("/v1/embeddings"),
        );

        expect(textModel).toMatchObject({
            id: expect.any(String),
            input_modalities: expect.any(Array),
            output_modalities: expect.any(Array),
            supported_endpoints: expect.arrayContaining(["/text/{prompt}"]),
        });
        expect(imageModel?.supported_endpoints).toContain("/image/{prompt}");
        expect(audioModel).toBeDefined();
        expect(embeddingModel).toBeDefined();
        for (const id of TRANSCRIPTION_MODEL_IDS) {
            expect(
                models.data.find((model) => model.id === id)
                    ?.supported_endpoints,
            ).toEqual(["/v1/audio/transcriptions"]);
        }
    });

    it("marks paid-only models on the OpenAI-compatible model list", async () => {
        const response = await fetchWorker("/v1/models", envWithEnter());
        const models = (await response.json()) as {
            data: { id: string; paid_only: boolean }[];
        };
        const paidOnly = (id: string) =>
            models.data.find((model) => model.id === id)?.paid_only;

        expect(paidOnly("anthropic/claude-haiku-5.5")).toBe(true);
        expect(paidOnly("openai/gpt-6-luna")).toBe(false);

        const retrieved = await fetchWorker(
            "/v1/models/anthropic/claude-haiku-5.5",
            envWithEnter(),
        );
        expect(await retrieved.json()).toMatchObject({ paid_only: true });
    });

    it("marks flat-rate billing on the OpenAI-compatible model list", async () => {
        const response = await fetchWorker("/v1/models", envWithEnter());
        const models = (await response.json()) as {
            data: { id: string; flat_rate?: boolean }[];
        };
        // Flat-rate services bill per request, not per token; the richer
        // `/models` listing already exposes this and callers picking between
        // per-token and per-request pricing need it on this endpoint too.
        const flatRateModel = models.data.find(
            (model) => model.id === "google/lyria-3.5",
        );
        expect(flatRateModel?.flat_rate).toBe(true);
        // Token-billed models omit the flag entirely.
        const tokenModel = models.data.find(
            (model) => model.id === "openai/gpt-5-nano",
        );
        expect(tokenModel).toBeDefined();
        expect(tokenModel).not.toHaveProperty("flat_rate");

        const retrieved = await fetchWorker(
            "/v1/models/google/lyria-3.5",
            envWithEnter(),
        );
        expect(await retrieved.json()).toMatchObject({ flat_rate: true });
    });

    it.each(["/models", "/audio/models"] as const)(
        "advertises transcription endpoints on %s",
        async (path) => {
            const response = await fetchWorker(path, envWithEnter());

            expect(response.status).toBe(200);
            const models = (await response.json()) as {
                name: string;
                supported_endpoints?: string[];
            }[];
            for (const name of TRANSCRIPTION_MODEL_IDS) {
                expect(
                    models.find((model) => model.name === name)
                        ?.supported_endpoints,
                ).toEqual(["/v1/audio/transcriptions"]);
            }
        },
    );

    it("serves fixed request pricing without auth", async () => {
        const response = await fetchWorker("/text/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            name: string;
            pricing_adjustments?: unknown[];
        }[];
        expect(
            models.find((model) => model.name === "perplexity/sonar")
                ?.pricing_adjustments,
        ).toEqual([
            expect.objectContaining({
                label: "Search",
                price: "2.5",
                currency: "pollen",
                quantity: 1_000,
                unit: "searches",
            }),
        ]);
    });

    it("labels image pricing units without auth", async () => {
        const response = await fetchWorker("/image/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            name: string;
            flat_rate?: boolean;
        }[];
        expect(
            models.find(({ name }) => name === "x-ai/grok-imagine-image")
                ?.flat_rate,
        ).toBe(true);
        expect(
            models.find(({ name }) => name === "google/gemini-3-pro-image")
                ?.flat_rate,
        ).toBe(false);
    });

    it("adds CORS headers on public model responses", async () => {
        const response = await fetchWorker("/image/models", envWithEnter(), {
            headers: { Origin: "https://pollinations.ai" },
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    });

    it("includes context windows on text model metadata", async () => {
        const response = await fetchWorker("/text/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            name: string;
            context_length?: number;
        }[];
        const modelsByName = new Map(
            models.map((model) => [model.name, model]),
        );
        const expectedModelsWithContext = getTextModelsInfo().filter(
            (model) => model.context_length != null,
        );

        expect(expectedModelsWithContext.length).toBeGreaterThan(0);
        for (const model of expectedModelsWithContext) {
            const servedModel = modelsByName.get(model.name);

            expect(model.context_length).toBeGreaterThan(0);
            expect(servedModel?.context_length).toBeGreaterThan(0);
            expect(servedModel?.context_length).toBe(model.context_length);
        }
    });

    it("advertises audio input support for Gemini Flash Lite", async () => {
        const response = await fetchWorker("/text/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            name: string;
            input_modalities?: string[];
        }[];
        const model = models.find(
            (candidate) => candidate.name === "google/gemini-2.5-flash-lite",
        );

        expect(model?.input_modalities).toEqual([
            "text",
            "image",
            "audio",
            "video",
        ]);
    });

    it("publishes a single canonical Perplexity Sonar model", async () => {
        const response = await fetchWorker("/text/models", envWithEnter());

        expect(response.status).toBe(200);
        const models = (await response.json()) as {
            name: string;
            title?: string;
        }[];

        expect(
            models.find((model) => model.name === "perplexity/sonar")?.title,
        ).toBe("Sonar Fast Search");
        // Sonar Pro and Reasoning Pro retired into aliases of Sonar. Other
        // Perplexity models, such as decision models, may use the prefix.
        expect(
            models
                .filter((model) => model.name.startsWith("perplexity/sonar"))
                .map((model) => model.name),
        ).toEqual(["perplexity/sonar"]);
        expect(models.some((model) => model.name === "perplexity-deep")).toBe(
            false,
        );
    });
});

fixtureTest(
    "coordinates every finite POST generation endpoint",
    async ({ paidApiKey }) => {
        const coordinatedPaths: string[] = [];
        const bindings = {
            ...env,
            GENERATION_COORDINATOR: {
                getByName: () => ({
                    startAndWait: async (job: GenerationJob) => {
                        coordinatedPaths.push(
                            new URL(job.request.url).pathname,
                        );
                        return {
                            status: "failed" as const,
                            error: {
                                httpStatus: 418,
                                headers: [["content-type", "text/plain"]],
                                body: new TextEncoder().encode("coordinated"),
                            },
                        };
                    },
                }),
            },
        } as unknown as CloudflareBindings;
        const json = (path: string, body: Record<string, unknown>) =>
            new Request(`https://staging.gen.pollinations.ai${path}`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
            });
        const multipart = (
            path: string,
            fileField: string,
            extra: Record<string, string> = {},
        ) => {
            const body = new FormData();
            for (const [name, value] of Object.entries(extra)) {
                body.append(name, value);
            }
            body.append(
                fileField,
                new File([new Uint8Array([1, 2, 3])], "input.wav", {
                    type: "audio/wav",
                }),
            );
            return new Request(`https://staging.gen.pollinations.ai${path}`, {
                method: "POST",
                headers: { Authorization: `Bearer ${paidApiKey}` },
                body,
            });
        };
        const requests = [
            json("/v1/embeddings", { input: "hello" }),
            json("/3d/object", {}),
            json("/v1/images/edits", {
                prompt: "make it blue",
                image: "https://example.com/source.png",
            }),
            multipart("/v1/audio/voice-changer", "audio"),
            multipart("/v1/audio/voice-isolator", "audio"),
            json("/v1/audio/speech", { input: "hello" }),
            json("/v1/audio/speech/with-timestamps", { input: "hello" }),
            multipart("/v1/audio/transcriptions", "file"),
        ];

        for (const request of requests) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(request, bindings, ctx);
            expect(response.status).toBe(418);
            expect(await response.text()).toBe("coordinated");
            await waitOnExecutionContext(ctx);
        }

        expect(coordinatedPaths).toEqual(
            requests.map((request) => new URL(request.url).pathname),
        );
    },
);

describe("model status", () => {
    it("shares only the regular hour within the same minute and filters cached routes", async () => {
        const bindings = { ...envWithEnter(), KV: env.KV, DB: env.DB };
        const path = "/models/status?minutes=60&traffic=regular";
        const start = Math.floor(Date.now() / 60_000) * 60_000;
        const clock = vi.spyOn(Date, "now").mockReturnValue(start + 1000);
        const data = [{ model: "openai", status_2xx: 42 }];
        const upstream = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                Response.json(
                    {
                        data: [
                            ...data,
                            { model: "openai", model_used: "community/gone" },
                        ],
                        meta: [{ name: "status_2xx" }],
                    },
                    { headers: { "CF-Cache-Status": "MISS" } },
                ),
            )
            .mockImplementation(async () => Response.json({ data: [] }));

        const first = await fetchWorker(path, bindings);
        const expected = { data, meta: [{ name: "status_2xx" }] };
        expect(await first.json()).toEqual(expected);
        clock.mockReturnValue(start + 50_000);
        const shared = await fetchWorker(path, bindings);
        expect(await shared.json()).toEqual(expected);
        expect(shared.headers.get("Cache-Control")).toBe("public, max-age=10");
        expect(upstream).toHaveBeenCalledTimes(1);

        for (const other of [
            "/models/status?minutes=60",
            "/models/status?minutes=240&traffic=regular",
        ]) {
            expect(await (await fetchWorker(other, bindings)).json()).toEqual({
                data: [],
            });
        }
        clock.mockReturnValue(start + 60_000);
        expect(await (await fetchWorker(path, bindings)).json()).toEqual({
            data: [],
        });
        expect(upstream).toHaveBeenCalledTimes(4);
    });

    it("never republishes errors or edge hits into the shared minute", async () => {
        const bindings = { ...envWithEnter(), KV: env.KV, DB: env.DB };
        const path = "/models/status?minutes=60&traffic=regular";
        const upstream = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response("busy", { status: 503 }))
            .mockResolvedValueOnce(
                Response.json(
                    { data: [] },
                    { headers: { "CF-Cache-Status": "HIT" } },
                ),
            )
            .mockResolvedValueOnce(
                Response.json({ data: [{ model: "openai" }] }),
            );
        const error = await fetchWorker(path, bindings);
        expect(error.status).toBe(503);
        expect(await error.text()).toBe("busy");
        expect(await (await fetchWorker(path, bindings)).json()).toEqual({
            data: [],
        });
        expect(await (await fetchWorker(path, bindings)).json()).toEqual({
            data: [{ model: "openai" }],
        });
        expect(upstream).toHaveBeenCalledTimes(3);
    });

    it("keeps serving route health if shared storage fails", async () => {
        const bindings = { ...envWithEnter(), KV: env.KV, DB: env.DB };
        vi.spyOn(env.KV, "get").mockRejectedValueOnce(new Error("read"));
        const write = vi
            .spyOn(env.KV, "put")
            .mockRejectedValueOnce(new Error("write"));
        const data = [{ model: "openai", status_2xx: 3 }];
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                { data },
                { headers: { "CF-Cache-Status": "EXPIRED" } },
            ),
        );
        const result = await fetchWorker(
            "/models/status?minutes=60&traffic=regular",
            bindings,
        );
        expect(await result.json()).toEqual({ data });
        expect(write).toHaveBeenCalledOnce();
    });

    it.each(["all", "regular"])(
        "proxies %s traffic with a separate 60 second edge cache",
        async (traffic) => {
            const upstream = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValueOnce(
                    Response.json({ data: [{ model: "test" }] }),
                );

            const response = await fetchWorker(
                `/models/status?minutes=15${traffic === "regular" ? "&traffic=regular" : ""}`,
            );
            expect(response.status).toBe(200);
            expect(response.headers.get("Cache-Control")).toBe(
                "public, max-age=60",
            );
            expect(await response.json()).toEqual({
                data: [{ model: "test" }],
            });

            const [url, init] = upstream.mock.calls[0] as [
                URL,
                { cf?: unknown },
            ];
            expect(url.pathname).toBe("/v0/pipes/model_route_health.json");
            expect(url.searchParams.get("minutes")).toBe("15");
            expect(url.searchParams.get("traffic")).toBe(traffic);
            expect(url.searchParams.has("token")).toBe(false);
            expect(init.cf).toEqual({
                cacheEverything: true,
                cacheTtlByStatus: { "200-299": 60, "300-599": -1 },
            });
        },
    );

    it("rejects unsupported traffic groups before contacting Tinybird", async () => {
        const response = await fetchWorker("/models/status?traffic=invalid");
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
            error: "traffic must be all or regular",
        });
    });

    it("rejects invalid minutes before contacting Tinybird", async () => {
        const upstream = vi.spyOn(globalThis, "fetch");
        for (const minutes of ["abc", "0", "-5", "1.5", "99999999"]) {
            const response = await fetchWorker(
                `/models/status?minutes=${minutes}`,
            );
            expect(response.status).toBe(400);
            expect(await response.json()).toEqual({
                error: "minutes must be an integer between 1 and 10080",
            });
        }
        expect(upstream).not.toHaveBeenCalled();
    });

    it("passes upstream errors through unchanged", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({ error: "upstream exploded" }, { status: 500 }),
        );

        const response = await fetchWorker("/models/status?minutes=15");
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "upstream exploded" });
    });

    it("proxies allowlisted public stats pipes with only their declared params", async () => {
        const upstream = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json({ data: [{ app: "a" }] }));

        const response = await fetchWorker(
            "/stats/app_top_weekly?limit=5&token=x&offset=9",
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe(
            "public, max-age=300",
        );
        expect(await response.json()).toEqual({ data: [{ app: "a" }] });

        const [url, init] = upstream.mock.calls[0] as [URL, { cf?: unknown }];
        expect(url.pathname).toBe("/v0/pipes/app_top_weekly.json");
        expect(url.searchParams.get("limit")).toBe("5");
        expect(url.searchParams.get("offset")).toBeNull();
        expect(url.searchParams.has("token")).toBe(false);
        expect(init).toMatchObject({
            headers: {
                Authorization: `Bearer ${env.TINYBIRD_GEN_STATS_READ_TOKEN}`,
            },
            redirect: "manual",
        });
        expect(init.cf).toEqual({
            cacheEverything: true,
            cacheTtlByStatus: { "200-299": 300, "300-599": -1 },
        });
    });

    it.each([
        "app_top_weekly?limit=abc",
        "app_top_weekly?limit=0",
        "app_top_weekly?limit=256",
        "weekly_health_stats?weeks_back=13",
        "weekly_health_stats?start_date=invalid",
        "weekly_health_stats?start_date=2026-13-45",
        "weekly_health_stats?start_date=2026-02-30",
        "app_directory_public?limit=-1",
    ])(
        "rejects invalid values before contacting Tinybird: %s",
        async (path) => {
            const upstream = vi.spyOn(globalThis, "fetch");
            const response = await fetchWorker(`/stats/${path}`);
            expect(response.status).toBe(400);
            expect(upstream).not.toHaveBeenCalled();
        },
    );

    it("rejects pipes outside the public stats allowlist", async () => {
        const upstream = vi.spyOn(globalThis, "fetch");
        for (const pipe of ["generation_event_v2", "constructor", "toString"]) {
            const response = await fetchWorker(`/stats/${pipe}`);
            expect(response.status).toBe(404);
        }
        expect(upstream).not.toHaveBeenCalled();
    });

    it("serves the 7-day model usage stats the dashboard prices models with", async () => {
        await env.KV.delete("model-stats-v3");
        const stats = { data: [{ model: "test", avg_cost_usd: 0.001 }] };
        const upstream = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(stats));

        const response = await fetchWorker("/models/stats");
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe(
            "public, max-age=300",
        );
        expect(await response.json()).toEqual(stats);
        const url = new URL(String(upstream.mock.calls[0]?.[0]));
        expect(url.pathname).toBe("/v0/pipes/public_model_stats.json");
        expect(url.searchParams.get("limit")).toBe("5000");
        expect(url.searchParams.has("token")).toBe(false);
        expect(upstream.mock.calls[0]?.[1]).toMatchObject({
            headers: {
                Authorization: `Bearer ${env.TINYBIRD_GEN_STATS_READ_TOKEN}`,
            },
            redirect: "manual",
        });
    });

    it("skips Tinybird when the stats credential is missing", async () => {
        await env.KV.delete("model-stats-v3");
        const upstream = vi.spyOn(globalThis, "fetch");
        const response = await fetchWorker("/models/stats", {
            ...envWithEnter(),
            KV: env.KV,
            TINYBIRD_GEN_STATS_READ_TOKEN: "",
        });
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(await response.json()).toEqual({ data: [] });
        expect(upstream).not.toHaveBeenCalled();
    });

    it("retries model usage stats after a failed read instead of caching it", async () => {
        await env.KV.delete("model-stats-v3");
        // A successful empty result is still cacheable.
        const stats = { data: [], rows: 0 };
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(new Response(null, { status: 429 }))
            .mockResolvedValueOnce(Response.json(stats));

        const bindings = { ...envWithEnter(), KV: env.KV };

        const failed = await fetchWorker("/models/stats", bindings);
        expect(failed.headers.get("Cache-Control")).toBe("no-store");
        expect(await failed.json()).toEqual({ data: [] });
        expect(await env.KV.get("model-stats-v3")).toBeNull();

        const retried = await fetchWorker("/models/stats", bindings);
        expect(retried.headers.get("Cache-Control")).toBe(
            "public, max-age=300",
        );
        expect(await retried.json()).toEqual(stats);
    });
});

fixtureTest(
    "serves Recraft SVG generation and editing through pinned OpenRouter",
    async ({ paidApiKey }) => {
        const openRouterEndpoint = "https://openrouter.ai/api/v1/images";
        const svg =
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><path d="M0 0h16v9H0z"/></svg>';
        const requests: Record<string, unknown>[] = [];

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (request.url === openRouterEndpoint) {
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-openrouter-key",
                    );
                    requests.push(
                        (await request.json()) as Record<string, unknown>,
                    );
                    return Response.json({
                        data: [
                            {
                                b64_json: Buffer.from(svg).toString("base64"),
                                media_type: "image/svg+xml",
                            },
                        ],
                        usage: {
                            prompt_tokens: 0,
                            completion_tokens: 4175,
                            total_tokens: 4175,
                            cost: 0.08,
                        },
                    });
                }
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const bindings = withInlineGenerationCoordinator({
            ...env,
            OPENROUTER_API_KEY: "test-openrouter-key",
        } as unknown as CloudflareBindings);

        const getContext = createExecutionContext();
        const getResponse = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/image/vector%20bee?model=recraft-svg&width=1280&height=720&seed=901",
                {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                },
            ),
            bindings,
            getContext,
        );
        expect(getResponse.status).toBe(200);
        expect(getResponse.headers.get("content-type")).toBe("image/svg+xml");
        expect(getResponse.headers.get("content-disposition")).toContain(
            ".svg",
        );
        expect(getResponse.headers.get("content-security-policy")).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        expect(getResponse.headers.get("x-content-type-options")).toBe(
            "nosniff",
        );
        expect(getResponse.headers.get("x-model-used")).toBe(
            "recraft/recraft-v4.1-vector",
        );
        expect(getResponse.headers.get("x-usage-completion-image-tokens")).toBe(
            "1",
        );
        expect(await getResponse.text()).toBe(svg);
        await waitOnExecutionContext(getContext);

        const generationContext = createExecutionContext();
        const generationResponse = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/v1/images/generations",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${paidApiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: "recraft-vector",
                        prompt: "vector flower",
                        response_format: "b64_json",
                        size: "1024x1024",
                        seed: 902,
                    }),
                },
            ),
            bindings,
            generationContext,
        );
        expect(generationResponse.status).toBe(200);
        const generation = (await generationResponse.json()) as {
            data: Array<{ b64_json: string; media_type?: string }>;
            usage: { output_tokens: number; total_tokens: number };
        };
        expect(generation.data[0]?.media_type).toBe("image/svg+xml");
        expect(
            Buffer.from(
                generation.data[0]?.b64_json || "",
                "base64",
            ).toString(),
        ).toBe(svg);
        expect(generation.usage.output_tokens).toBe(1);
        expect(generation.usage.total_tokens).toBe(1);
        await waitOnExecutionContext(generationContext);

        // Completed media stays public when the caller retries without a key.
        const urlContext = createExecutionContext();
        const urlResponse = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/v1/images/generations",
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: "recraft-vector",
                        prompt: "vector flower",
                        response_format: "url",
                        size: "1024x1024",
                        seed: 902,
                    }),
                },
            ),
            bindings,
            urlContext,
        );
        expect(urlResponse.status).toBe(200);
        expect(urlResponse.headers.get("x-cache")).toBe("HIT");
        expect(urlResponse.headers.get("x-cache-type")).toBeNull();
        const urlGeneration = (await urlResponse.json()) as {
            data: Array<{ url: string; media_type?: string }>;
        };
        expect(urlGeneration.data[0]?.media_type).toBe("image/svg+xml");
        await waitOnExecutionContext(urlContext);

        const storedUrl = new URL(urlGeneration.data[0]?.url || "");
        expect(storedUrl.origin).toBe("https://media.pollinations.ai");
        const cachedResponse = await bindings.MEDIA.get(
            storedUrl.pathname.slice(1),
        );
        if (!cachedResponse) throw new Error("Generated SVG was not stored");
        expect(cachedResponse.status).toBe(200);
        expect(cachedResponse.headers.get("content-type")).toBe(
            "image/svg+xml",
        );
        expect(await cachedResponse.text()).toBe(svg);

        const editContext = createExecutionContext();
        const editResponse = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/images/edits", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "recraft-v4.1-svg",
                    prompt: "make the flower blue",
                    image: "https://example.com/source.svg",
                    size: "1024x1024",
                    seed: 903,
                }),
            }),
            bindings,
            editContext,
        );
        expect(editResponse.status).toBe(200);
        const edit = (await editResponse.json()) as {
            data: Array<{ b64_json: string; media_type?: string }>;
            usage: {
                input_tokens_details: { image_tokens: number };
                output_tokens: number;
            };
        };
        expect(edit.data[0]?.media_type).toBe("image/svg+xml");
        expect(edit.usage.input_tokens_details.image_tokens).toBe(0);
        expect(edit.usage.output_tokens).toBe(1);
        await waitOnExecutionContext(editContext);

        expect(requests).toHaveLength(3);
        expect(requests[0]).toEqual({
            model: "recraft/recraft-v4.1-vector",
            prompt: "vector bee",
            n: 1,
            provider: { only: ["recraft"], allow_fallbacks: false },
            aspect_ratio: "16:9",
        });
        expect(requests[2]).toMatchObject({
            model: "recraft/recraft-v4.1-vector",
            prompt: "make the flower blue",
            provider: { only: ["recraft"], allow_fallbacks: false },
            input_references: [
                {
                    type: "image_url",
                    image_url: { url: "https://example.com/source.svg" },
                },
            ],
        });

        // A URL response must work on the first generation, including when a
        // generic client supplies a stream flag this image endpoint ignores.
        for (const endpoint of ["generations", "edits"]) {
            for (const stream of [false, true]) {
                const body = {
                    model: "recraft-vector",
                    prompt: `cold stored URL ${endpoint} ${stream}`,
                    response_format: "url",
                    seed: 910,
                    stream,
                    ...(endpoint === "edits" && {
                        image: "https://example.com/source.svg",
                    }),
                };
                const countBefore = requests.length;
                let storedUrl: string | undefined;
                for (const authorization of [
                    `Bearer ${paidApiKey}`,
                    undefined,
                ]) {
                    const ctx = createExecutionContext();
                    const headers = new Headers({
                        "Content-Type": "application/json",
                    });
                    if (authorization)
                        headers.set("Authorization", authorization);
                    const response = await worker.fetch(
                        new Request(
                            `https://staging.gen.pollinations.ai/v1/images/${endpoint}`,
                            {
                                method: "POST",
                                headers,
                                body: JSON.stringify(body),
                            },
                        ),
                        bindings,
                        ctx,
                    );
                    expect(response.status).toBe(200);
                    const result = await response.json<{
                        data: Array<{ url: string }>;
                    }>();
                    const url = result.data[0].url;
                    expect(url).toMatch(
                        /^https:\/\/media\.pollinations\.ai\/[a-f0-9]{64}$/,
                    );
                    expect(response.headers.get("Link")).toBe(
                        `<${url}>; rel="enclosure"`,
                    );
                    if (storedUrl) expect(url).toBe(storedUrl);
                    storedUrl = url;
                    const stored = await bindings.MEDIA.get(
                        new URL(url).pathname.slice(1),
                    );
                    expect(await stored?.text()).toBe(svg);
                    await waitOnExecutionContext(ctx);
                }
                expect(requests).toHaveLength(countBefore + 1);
            }
        }
    },
);

fixtureTest(
    "routes OpenAI-compatible Qwen instructions through DashScope",
    async ({ paidApiKey }) => {
        const calls: string[] = [];

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (
                    request.url ===
                    "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer"
                ) {
                    await expect(request.json()).resolves.toEqual({
                        model: "qwen-audio-3.0-tts-flash",
                        input: {
                            text: "Hello Qwen",
                            voice: "loongeva_v3.6",
                        },
                        parameters: { instruction: "speak softly" },
                    });

                    return Response.json({
                        output: {
                            audio: { url: "https://dashscope.test/audio.wav" },
                        },
                        usage: { characters: 10 },
                    });
                }

                if (request.url === "https://dashscope.test/audio.wav") {
                    return new Response(new Uint8Array([82, 73, 70, 70]), {
                        headers: { "Content-Type": "audio/wav" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "qwen-tts-instruct",
                    input: "Hello Qwen",
                    voice: "nova",
                    instructions: "speak softly",
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                DASHSCOPE_API_KEY: "test-dashscope-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("audio/wav");
        expect(response.headers.get("x-model-used")).toBe(
            "qwen/qwen-audio-3.0-tts-flash",
        );
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "10",
        );
        expect(response.headers.get("x-tts-voice")).toBe("loongeva_v3.6");
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);

        expect(calls).toContain(
            "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        );
        expect(
            calls.some((url) => new URL(url).hostname === "api.elevenlabs.io"),
        ).toBe(false);
    },
);

fixtureTest(
    "routes simple CSM audio requests through DeepInfra",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        const deepInfraEndpoint =
            "https://api.deepinfra.com/v1/openai/audio/speech";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === deepInfraEndpoint) {
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-deepinfra-key",
                    );
                    await expect(request.json()).resolves.toEqual({
                        model: "sesame/csm-1b",
                        input: "Hello CSM",
                        voice: "read_speech_a",
                        response_format: "mp3",
                    });

                    return new Response(
                        new Uint8Array([0xff, 0xfb, 0x90, 0x64]),
                        {
                            headers: { "Content-Type": "audio/mpeg" },
                        },
                    );
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/audio/Hello%20CSM?model=csm&voice=read_speech_a&response_format=mp3",
                {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                },
            ),
            withInlineGenerationCoordinator({
                ...env,
                DEEPINFRA_API_KEY: "test-deepinfra-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("audio/mpeg");
        expect(response.headers.get("x-model-used")).toBe("sesame/csm-1b");
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "9",
        );
        expect(response.headers.get("x-tts-voice")).toBe("read_speech_a");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
            new Uint8Array([0xff, 0xfb, 0x90, 0x64]),
        );

        await waitOnExecutionContext(ctx);
        expect(calls).toContain(deepInfraEndpoint);
        expect(
            calls.some((url) => new URL(url).hostname === "openrouter.ai"),
        ).toBe(false);
    },
);

fixtureTest(
    "rejects CSM input over 200 characters before calling DeepInfra",
    async ({ paidApiKey }) => {
        const deepInfraEndpoint =
            "https://api.deepinfra.com/v1/openai/audio/speech";
        const calls: string[] = [];

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const cases = [
            {
                input: "a".repeat(201),
                voice: "conversational_a",
                response_format: "mp3",
                message: "Maximum is 200",
            },
        ];

        for (const testCase of cases) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://staging.gen.pollinations.ai/v1/audio/speech",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${paidApiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            model: "csm-1b",
                            input: testCase.input,
                            voice: testCase.voice,
                            response_format: testCase.response_format,
                        }),
                    },
                ),
                withInlineGenerationCoordinator({
                    ...env,
                    DEEPINFRA_API_KEY: "test-deepinfra-key",
                } as unknown as CloudflareBindings),
                ctx,
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: { message: expect.stringContaining(testCase.message) },
            });
            await waitOnExecutionContext(ctx);
        }

        expect(calls).not.toContain(deepInfraEndpoint);
    },
);

fixtureTest(
    "routes Kokoro aliases and default voice through DeepInfra",
    async ({ paidApiKey }) => {
        const deepInfraEndpoint =
            "https://api.deepinfra.com/v1/openai/audio/speech";
        const providerBodies: unknown[] = [];

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);

                if (request.url === deepInfraEndpoint) {
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-deepinfra-key",
                    );
                    providerBodies.push(await request.json());
                    return new Response(
                        new Uint8Array([0x52, 0x49, 0x46, 0x46]),
                        {
                            headers: { "Content-Type": "audio/wav" },
                        },
                    );
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const postContext = createExecutionContext();
        const postResponse = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "kokoro-tts",
                    input: "Hi 😀",
                    voice: "bf_emma",
                    response_format: "wav",
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                DEEPINFRA_API_KEY: "test-deepinfra-key",
            } as unknown as CloudflareBindings),
            postContext,
        );

        expect(postResponse.status).toBe(200);
        expect(postResponse.headers.get("content-type")).toBe("audio/wav");
        expect(postResponse.headers.get("x-model-used")).toBe(
            "hexgrad/kokoro-82m",
        );
        expect(
            postResponse.headers.get("x-usage-completion-audio-tokens"),
        ).toBe("4");
        expect(postResponse.headers.get("x-tts-voice")).toBe("bf_emma");
        await postResponse.arrayBuffer();
        await waitOnExecutionContext(postContext);

        const getContext = createExecutionContext();
        const getResponse = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/audio/Hello%20Kokoro?model=hexgrad-kokoro-82m&response_format=mp3",
                {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                },
            ),
            withInlineGenerationCoordinator({
                ...env,
                DEEPINFRA_API_KEY: "test-deepinfra-key",
            } as unknown as CloudflareBindings),
            getContext,
        );

        expect(getResponse.status).toBe(200);
        expect(getResponse.headers.get("x-model-used")).toBe(
            "hexgrad/kokoro-82m",
        );
        expect(getResponse.headers.get("x-tts-voice")).toBe("af_alloy");
        await getResponse.arrayBuffer();
        await waitOnExecutionContext(getContext);

        expect(providerBodies).toEqual([
            {
                model: "hexgrad/Kokoro-82M",
                input: "Hi 😀",
                voice: "bf_emma",
                response_format: "wav",
            },
            {
                model: "hexgrad/Kokoro-82M",
                input: "Hello Kokoro",
                voice: "af_alloy",
                response_format: "mp3",
            },
        ]);
    },
);

fixtureTest(
    "routes Lyria aliases through the Vertex interactions API",
    async ({ paidApiKey }) => {
        const endpoint =
            "https://aiplatform.googleapis.com/v1beta1/projects/test-project/locations/global/interactions";
        const calls: string[] = [];
        vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
            "test-google-token",
        );

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === endpoint) {
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-google-token",
                    );
                    await expect(request.json()).resolves.toEqual({
                        model: "lyria-3-clip-preview",
                        input: [
                            {
                                type: "text",
                                text: "bright French house with warm vocals",
                            },
                        ],
                    });

                    return Response.json({
                        status: "completed",
                        outputs: [
                            { type: "text", text: "generated lyrics" },
                            {
                                type: "audio",
                                mime_type: "audio/mpeg",
                                data: "//uQZA==",
                            },
                        ],
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/audio/bright%20French%20house%20with%20warm%20vocals?model=lyria&duration=30",
                {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                },
            ),
            withInlineGenerationCoordinator({
                ...env,
                GOOGLE_PROJECT_ID: "test-project",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("audio/mpeg");
        expect(response.headers.get("x-model-used")).toBe(
            "google/lyria-3-clip-preview",
        );
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "1",
        );
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
            new Uint8Array([0xff, 0xfb, 0x90, 0x64]),
        );

        await waitOnExecutionContext(ctx);
        expect(calls).toContain(endpoint);
        expect(
            calls.some((url) => new URL(url).hostname === "api.elevenlabs.io"),
        ).toBe(false);
    },
);

fixtureTest(
    "rejects unsupported Lyria duration and output format",
    async ({ paidApiKey }) => {
        vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
            "test-google-token",
        );
        const upstreamCalls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                upstreamCalls.push(request.url);
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const cases = [
            {
                body: {
                    model: "lyria-3-clip",
                    input: "slow ambient strings",
                    duration: 20,
                },
                message: "Unsupported duration for google/lyria-3-clip-preview",
            },
            {
                body: {
                    model: "lyria-3",
                    input: "slow ambient strings",
                    response_format: "wav",
                },
                message: "only supports mp3",
            },
        ];

        for (const testCase of cases) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://staging.gen.pollinations.ai/v1/audio/speech",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${paidApiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify(testCase.body),
                    },
                ),
                withInlineGenerationCoordinator({
                    ...env,
                    GOOGLE_PROJECT_ID: "test-project",
                } as unknown as CloudflareBindings),
                ctx,
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: { message: expect.stringContaining(testCase.message) },
            });
            await waitOnExecutionContext(ctx);
        }

        expect(
            upstreamCalls.some(
                (url) => new URL(url).hostname === "aiplatform.googleapis.com",
            ),
        ).toBe(false);
    },
);

it("lists Lyria with its aliases and text-to-audio modalities", async () => {
    const response = await fetchWorker("/audio/models");

    expect(response.status).toBe(200);
    const models = (await response.json()) as {
        name: string;
        aliases?: string[];
        input_modalities?: string[];
        output_modalities?: string[];
    }[];
    const model = models.find(
        (candidate) => candidate.name === "google/lyria-3-clip-preview",
    );
    expect(model?.aliases).toEqual(["lyria", "lyria-3", "lyria-3-clip"]);
    expect(model?.input_modalities).toEqual(["text"]);
    expect(model?.output_modalities).toEqual(["audio"]);
});

fixtureTest(
    "loads an octet-stream elevenmusic reference from any public URL",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        const referenceAudioUrl =
            "https://cdn.example.com/test-music-reference";
        const uploadUrl = "https://api.elevenlabs.io/v1/music/upload";
        const composeUrl = "https://api.elevenlabs.io/v1/music";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === referenceAudioUrl) {
                    expect(request.headers.get("User-Agent")).toBe(
                        "Pollinations/1.0",
                    );
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: {
                            "Content-Type":
                                "Application/Octet-Stream; charset=binary",
                        },
                    });
                }

                if (request.url === uploadUrl) {
                    expect(request.headers.get("xi-api-key")).toBe(
                        "test-eleven-key",
                    );
                    const formData = await request.formData();
                    const file = formData.get("file");
                    expect(file).toBeInstanceOf(File);
                    expect((file as File).type).toBe(
                        "application/octet-stream",
                    );
                    expect(formData.get("extract_composition_plan")).toBe(
                        "music_v2",
                    );
                    return Response.json({
                        song_id: "reference-song",
                        composition_plan: {
                            chunks: [{ duration_ms: 30_000 }],
                        },
                    });
                }

                if (request.url === composeUrl) {
                    const body = (await request.json()) as {
                        composition_plan: {
                            chunks: Array<{
                                conditioning_ref: { song_id: string };
                            }>;
                        };
                    };
                    expect(
                        body.composition_plan.chunks[0].conditioning_ref
                            .song_id,
                    ).toBe("reference-song");
                    return new Response(new Uint8Array([1, 2, 3, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "elevenmusic",
                    input: "warm indie disco",
                    duration: 30,
                    reference_audio: referenceAudioUrl,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                ELEVENLABS_API_KEY: "test-eleven-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("30");
        await response.arrayBuffer();
        await waitOnExecutionContext(ctx);
        expect(calls).toEqual(
            expect.arrayContaining([referenceAudioUrl, uploadUrl, composeUrl]),
        );
    },
);

fixtureTest(
    "ends a music model list on the first compose failure after a paid reference upload",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        const events: Record<string, unknown>[] = [];
        const referenceAudioUrl =
            "https://cdn.example.com/test-music-reference";
        const uploadUrl = "https://api.elevenlabs.io/v1/music/upload";
        const composeUrl = "https://api.elevenlabs.io/v1/music";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);
                if (request.url === referenceAudioUrl) {
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }
                if (request.url === uploadUrl) {
                    return Response.json({
                        song_id: "reference-song",
                        composition_plan: {
                            chunks: [{ duration_ms: 20_000 }],
                        },
                    });
                }
                if (request.url === composeUrl) {
                    return new Response("upstream busy", { status: 503 });
                }
                if (request.url.startsWith("http://localhost:7181/v0/events")) {
                    for (const line of (await request.text()).split("\n")) {
                        if (line) events.push(JSON.parse(line));
                    }
                    return Response.json({});
                }
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "elevenlabs/music-v2,elevenlabs/music-v2",
                    input: "warm indie disco",
                    duration: 30,
                    reference_audio: referenceAudioUrl,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                ELEVENLABS_API_KEY: "test-eleven-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(503);
        await response.text();
        await waitOnExecutionContext(ctx);
        // The second list entry would pay for another upload nobody is billed for.
        expect(calls.filter((url) => url === uploadUrl)).toHaveLength(1);
        expect(calls.filter((url) => url === composeUrl)).toHaveLength(1);
        expect(events).toContainEqual(
            expect.objectContaining({
                isBilledUsage: true,
                tokenCountPromptAudioSeconds: 20,
            }),
        );
    },
);

fixtureTest("rejects private reference_audio URLs", async ({ paidApiKey }) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (
            request.url.startsWith(
                "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
            ) ||
            request.url.startsWith("http://localhost:7181/")
        ) {
            return Response.json({ data: [] });
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${paidApiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: "elevenmusic",
                input: "warm indie disco",
                reference_audio: "https://localhost/reference.mp3",
            }),
        }),
        withInlineGenerationCoordinator(env as unknown as CloudflareBindings),
        ctx,
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
        error: {
            message:
                "reference_audio must be a public HTTP(S) URL without credentials",
        },
    });
    await waitOnExecutionContext(ctx);
});

fixtureTest(
    "returns 400 once for an unreachable public reference",
    async ({ paidApiKey }) => {
        const referenceAudioUrl = "https://cdn.example.com/expired-reference";
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);
                if (request.url === referenceAudioUrl) {
                    return Response.json(
                        { error: "Not found" },
                        { status: 404 },
                    );
                }
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "elevenmusic",
                    input: "warm indie disco",
                    reference_audio: referenceAudioUrl,
                }),
            }),
            withInlineGenerationCoordinator(
                env as unknown as CloudflareBindings,
            ),
            ctx,
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message:
                    "Failed to fetch reference_audio: cdn.example.com returned 404",
            },
        });
        await waitOnExecutionContext(ctx);
        expect(calls.filter((url) => url === referenceAudioUrl)).toHaveLength(
            1,
        );
        expect(
            calls.some((url) => new URL(url).hostname === "api.elevenlabs.io"),
        ).toBe(false);
    },
);

fixtureTest(
    "rejects non-audio and oversized media references",
    async ({ paidApiKey }) => {
        const nonAudioUrl = "https://cdn.example.com/not-an-audio-reference";
        const oversizedUrl =
            "https://cdn.example.com/oversized-audio-reference";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (request.url === nonAudioUrl) {
                    return new Response(new Uint8Array([1, 2, 3]), {
                        headers: { "Content-Type": "image/png" },
                    });
                }
                if (request.url === oversizedUrl) {
                    return new Response(new Uint8Array(), {
                        headers: {
                            "Content-Type": "audio/wav",
                            "Content-Length": String(20 * 1024 * 1024 + 1),
                        },
                    });
                }
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        for (const [referenceAudio, message] of [
            [nonAudioUrl, "reference_audio must point to an audio file"],
            [oversizedUrl, "reference_audio is too large"],
        ] as const) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://staging.gen.pollinations.ai/v1/audio/speech",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${paidApiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            model: "elevenmusic",
                            input: "warm indie disco",
                            reference_audio: referenceAudio,
                        }),
                    },
                ),
                withInlineGenerationCoordinator(
                    env as unknown as CloudflareBindings,
                ),
                ctx,
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: { message: expect.stringContaining(message) },
            });
            await waitOnExecutionContext(ctx);
        }
    },
);

fixtureTest(
    "rejects legacy multipart reference file fields explicitly",
    async ({ paidApiKey }) => {
        for (const fieldName of ["reference_audio", "file"]) {
            const formData = new FormData();
            formData.append("model", "elevenmusic");
            formData.append("input", "warm indie disco");
            formData.append(
                fieldName,
                new File([new Uint8Array([73, 68, 51, 4])], "reference.mp3", {
                    type: "audio/mpeg",
                }),
            );

            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://staging.gen.pollinations.ai/v1/audio/speech",
                    {
                        method: "POST",
                        headers: { Authorization: `Bearer ${paidApiKey}` },
                        body: formData,
                    },
                ),
                withInlineGenerationCoordinator(
                    env as unknown as CloudflareBindings,
                ),
                ctx,
            );

            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    message:
                        "reference_audio must be a public HTTP(S) URL, not a file upload",
                },
            });
            await waitOnExecutionContext(ctx);
        }
    },
);

fixtureTest(
    "does not expose the dedicated music upload endpoint",
    async ({ paidApiKey }) => {
        const formData = new FormData();
        formData.append(
            "file",
            new File([new Uint8Array([73, 68, 51, 4])], "reference.mp3", {
                type: "audio/mpeg",
            }),
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/v1/audio/music/upload",
                {
                    method: "POST",
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                    body: formData,
                },
            ),
            env as unknown as CloudflareBindings,
            ctx,
        );

        expect(response.status).toBe(404);
        await waitOnExecutionContext(ctx);
    },
);

fixtureTest(
    "routes stable-audio-3-medium requests through the fal queue",
    async ({ paidApiKey }) => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const calls: string[] = [];
        const falEndpoint =
            "https://queue.fal.run/fal-ai/stable-audio-3/medium/text-to-audio";
        const statusUrl = `${falEndpoint}/requests/sa3/status`;
        const resultUrl = `${falEndpoint}/requests/sa3`;
        const falFileUrl = "https://v3.fal.media/files/test-stable-audio.mp3";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === falEndpoint) {
                    // fal auth uses `Key`, not `Bearer`.
                    expect(request.headers.get("authorization")).toBe(
                        "Key test-fal-key",
                    );

                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    expect(body.prompt).toBe("lofi rain loop");
                    expect(body.duration).toBe(12);
                    expect(body.num_inference_steps).toBe(6);
                    expect(body.seed).toBe(42);

                    return Response.json({
                        request_id: "sa3",
                        status_url: statusUrl,
                        response_url: resultUrl,
                    });
                }

                if (request.url === statusUrl) {
                    return Response.json({ status: "COMPLETED" });
                }

                if (request.url === resultUrl) {
                    return Response.json({
                        audio: { url: falFileUrl, content_type: "audio/mpeg" },
                        seed: 42,
                    });
                }

                if (request.url === falFileUrl) {
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const pending = worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/audio/lofi%20rain%20loop?model=stable-audio-3-medium&seconds=12&steps=6&seed=42",
                {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                },
            ),
            withInlineGenerationCoordinator({
                ...env,
                FAL_KEY: "test-fal-key",
            } as unknown as CloudflareBindings),
            ctx,
        );
        // The first status poll follows a five-second wait.
        await vi.waitFor(() => expect(calls).toContain(falEndpoint));
        await vi.advanceTimersByTimeAsync(5_000);
        const response = await pending;

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("audio/mpeg");
        expect(response.headers.get("x-model-used")).toBe(
            "stability-ai/stable-audio-3-medium",
        );
        // text-to-audio bills 1 output audio unit ($0.0376 per generation).
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "1",
        );
        // no reference clip → no input audio unit billed.
        expect(response.headers.get("x-usage-prompt-audio-tokens")).toBeNull();
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);

        expect(calls).toContain(falEndpoint);
        expect(calls).toContain(resultUrl);
        expect(calls).toContain(falFileUrl);
    },
);

fixtureTest(
    "routes stable-audio-3-medium reference_audio through fal audio-to-audio",
    async ({ paidApiKey }) => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const calls: string[] = [];
        const a2aEndpoint =
            "https://queue.fal.run/fal-ai/stable-audio-3/medium/audio-to-audio";
        const statusUrl = `${a2aEndpoint}/requests/a2a/status`;
        const resultUrl = `${a2aEndpoint}/requests/a2a`;
        const falFileUrl = "https://v3.fal.media/files/test-a2a.mp3";
        const referenceAudioUrl =
            "https://media.pollinations.ai/test-reference-audio";
        let sentAudioUrl: unknown;

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === referenceAudioUrl) {
                    return new Response(new Uint8Array([82, 73, 70, 70]), {
                        headers: { "Content-Type": "audio/wav" },
                    });
                }

                if (request.url === a2aEndpoint) {
                    expect(request.headers.get("authorization")).toBe(
                        "Key test-fal-key",
                    );
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    expect(body.prompt).toBe("warm pads");
                    // no strength → fal keeps its default init_noise_level.
                    expect(body.init_noise_level).toBeUndefined();
                    sentAudioUrl = body.audio_url;

                    return Response.json({
                        request_id: "a2a",
                        status_url: statusUrl,
                        response_url: resultUrl,
                    });
                }

                if (request.url === statusUrl) {
                    return Response.json({ status: "COMPLETED" });
                }

                if (request.url === resultUrl) {
                    return Response.json({
                        audio: { url: falFileUrl, content_type: "audio/mpeg" },
                        seed: 1,
                    });
                }

                if (request.url === falFileUrl) {
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const pending = worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "stable-audio-3-medium",
                    input: "warm pads",
                    reference_audio: referenceAudioUrl,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                FAL_KEY: "test-fal-key",
            } as unknown as CloudflareBindings),
            ctx,
        );
        await vi.waitFor(() => expect(calls).toContain(a2aEndpoint));
        await vi.advanceTimersByTimeAsync(5_000);
        const response = await pending;

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "stability-ai/stable-audio-3-medium",
        );
        // audio-to-audio bills 1 output unit + 1 input unit
        // ($0.0376 + $0.0041 = $0.0417 per generation).
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "1",
        );
        expect(response.headers.get("x-usage-prompt-audio-tokens")).toBe("1");
        // reference clip is forwarded as a base64 data-URI audio_url.
        expect(String(sentAudioUrl)).toMatch(/^data:audio\/wav;base64,/);
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);

        expect(calls).toContain(referenceAudioUrl);
        expect(calls).toContain(a2aEndpoint);
        expect(calls).toContain(resultUrl);
        expect(calls).toContain(falFileUrl);
    },
);

fixtureTest(
    "maps stable-audio-3-medium strength to fal init_noise_level",
    async ({ paidApiKey }) => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const calls: string[] = [];
        const a2aEndpoint =
            "https://queue.fal.run/fal-ai/stable-audio-3/medium/audio-to-audio";
        const statusUrl = `${a2aEndpoint}/requests/a2a-strength/status`;
        const resultUrl = `${a2aEndpoint}/requests/a2a-strength`;
        const falFileUrl = "https://v3.fal.media/files/test-a2a-strength.mp3";
        const referenceAudioUrl =
            "https://media.pollinations.ai/test-reference-audio";
        let sentInitNoiseLevel: unknown;

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === referenceAudioUrl) {
                    return new Response(new Uint8Array([82, 73, 70, 70]), {
                        headers: { "Content-Type": "audio/wav" },
                    });
                }

                if (request.url === a2aEndpoint) {
                    const body = (await request.json()) as Record<
                        string,
                        unknown
                    >;
                    sentInitNoiseLevel = body.init_noise_level;

                    return Response.json({
                        request_id: "a2a-strength",
                        status_url: statusUrl,
                        response_url: resultUrl,
                    });
                }

                if (request.url === statusUrl) {
                    return Response.json({ status: "COMPLETED" });
                }

                if (request.url === resultUrl) {
                    return Response.json({
                        audio: { url: falFileUrl, content_type: "audio/mpeg" },
                        seed: 1,
                    });
                }

                if (request.url === falFileUrl) {
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const pending = worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "stable-audio-3-medium",
                    input: "warm pads",
                    reference_audio: referenceAudioUrl,
                    strength: 0.05,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                FAL_KEY: "test-fal-key",
            } as unknown as CloudflareBindings),
            ctx,
        );
        await vi.waitFor(() => expect(calls).toContain(a2aEndpoint));
        await vi.advanceTimersByTimeAsync(5_000);
        const response = await pending;

        expect(response.status).toBe(200);
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);
        expect(sentInitNoiseLevel).toBe(0.05);
    },
);

it("lists stable-audio-3-medium in audio models", async () => {
    const response = await fetchWorker("/audio/models");

    expect(response.status).toBe(200);
    const models = (await response.json()) as {
        name: string;
        input_modalities?: string[];
    }[];
    const model = models.find(
        (candidate) => candidate.name === "stability-ai/stable-audio-3-medium",
    );
    expect(model?.input_modalities).toEqual(["text", "audio"]);
});

fixtureTest(
    "routes stable-audio-3-large text-to-audio through Stability (async submit + poll)",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        const generationId = "test-generation-id";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                // 1) Submit — Stability's direct API is async: returns 202 + { id }.
                if (
                    request.url ===
                    "https://api.stability.ai/v2beta/audio/stable-audio/text-to-audio"
                ) {
                    expect(request.method).toBe("POST");
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-stability-key",
                    );
                    expect(request.headers.get("accept")).toBe("audio/*");

                    const formData = await request.formData();
                    expect(formData.get("prompt")).toBe("lofi rain loop");
                    // The direct API only accepts model=stable-audio-3.
                    expect(formData.get("model")).toBe("stable-audio-3");
                    expect(formData.get("duration")).toBe("12");
                    expect(formData.get("steps")).toBe("6");
                    expect(formData.get("seed")).toBe("42");
                    expect(formData.get("output_format")).toBe("mp3");
                    expect(formData.get("negative_prompt")).toBe("vocals");

                    return Response.json({ id: generationId }, { status: 202 });
                }

                // 2) Poll results — wants Accept: */*, returns 200 + audio.
                if (
                    request.url ===
                    `https://api.stability.ai/v2beta/results/${generationId}`
                ) {
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-stability-key",
                    );
                    expect(request.headers.get("accept")).toBe("*/*");

                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/audio/lofi%20rain%20loop?model=stable-audio-3-large&seconds=12&steps=6&seed=42&negative_prompt=vocals",
                {
                    headers: { Authorization: `Bearer ${paidApiKey}` },
                },
            ),
            withInlineGenerationCoordinator({
                ...env,
                STABILITY_API_KEY: "test-stability-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("audio/mpeg");
        expect(response.headers.get("x-model-used")).toBe(
            "stability-ai/stable-audio-3",
        );
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "1",
        );
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);

        expect(calls).toContain(
            "https://api.stability.ai/v2beta/audio/stable-audio/text-to-audio",
        );
        expect(calls).toContain(
            `https://api.stability.ai/v2beta/results/${generationId}`,
        );
    },
    20_000,
);

fixtureTest(
    "routes stable-audio-3-large reference_audio through Stability audio-to-audio",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        const generationId = "test-a2a-generation-id";
        const a2aEndpoint =
            "https://api.stability.ai/v2beta/audio/stable-audio/audio-to-audio";
        const referenceAudioUrl =
            "https://media.pollinations.ai/test-reference-audio";

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (request.url === referenceAudioUrl) {
                    return new Response(new Uint8Array([82, 73, 70, 70]), {
                        headers: { "Content-Type": "audio/wav" },
                    });
                }

                // Submit goes to the audio-to-audio endpoint with the clip.
                if (request.url === a2aEndpoint) {
                    expect(request.method).toBe("POST");
                    expect(request.headers.get("authorization")).toBe(
                        "Bearer test-stability-key",
                    );
                    expect(request.headers.get("accept")).toBe("audio/*");

                    const formData = await request.formData();
                    expect(formData.get("prompt")).toBe("warm pads");
                    expect(formData.get("model")).toBe("stable-audio-3");
                    expect(formData.get("output_format")).toBe("mp3");
                    // a2a sends the reference clip and still needs a
                    // duration: the clip does not set the output length.
                    expect(formData.get("audio")).toBeInstanceOf(File);
                    expect(formData.get("duration")).toBe("190");
                    // no strength → Stability's default applies.
                    expect(formData.get("strength")).toBeNull();

                    return Response.json({ id: generationId }, { status: 202 });
                }

                if (
                    request.url ===
                    `https://api.stability.ai/v2beta/results/${generationId}`
                ) {
                    expect(request.headers.get("accept")).toBe("*/*");
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "stable-audio-3-large",
                    input: "warm pads",
                    reference_audio: referenceAudioUrl,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                STABILITY_API_KEY: "test-stability-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "stability-ai/stable-audio-3",
        );
        // a2a bills the same flat fee as text-to-audio ($0.26 = 1 unit).
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "1",
        );
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);

        expect(calls).toContain(referenceAudioUrl);
        expect(calls).toContain(a2aEndpoint);
        expect(calls).toContain(
            `https://api.stability.ai/v2beta/results/${generationId}`,
        );
    },
    20_000,
);

fixtureTest(
    "sends stable-audio-3-large strength and duration on audio-to-audio",
    async ({ paidApiKey }) => {
        const generationId = "test-a2a-strength-generation-id";
        const a2aEndpoint =
            "https://api.stability.ai/v2beta/audio/stable-audio/audio-to-audio";
        const referenceAudioUrl =
            "https://media.pollinations.ai/test-reference-audio";
        let sentForm: FormData | undefined;

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);

                if (request.url === referenceAudioUrl) {
                    return new Response(new Uint8Array([82, 73, 70, 70]), {
                        headers: { "Content-Type": "audio/wav" },
                    });
                }

                if (request.url === a2aEndpoint) {
                    sentForm = await request.formData();
                    return Response.json({ id: generationId }, { status: 202 });
                }

                if (
                    request.url ===
                    `https://api.stability.ai/v2beta/results/${generationId}`
                ) {
                    return new Response(new Uint8Array([73, 68, 51, 4]), {
                        headers: { "Content-Type": "audio/mpeg" },
                    });
                }

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "stable-audio-3-large",
                    input: "warm pads",
                    reference_audio: referenceAudioUrl,
                    duration: 35.5,
                    strength: 0.3,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                STABILITY_API_KEY: "test-stability-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        await response.arrayBuffer();

        await waitOnExecutionContext(ctx);
        expect(sentForm?.get("audio")).toBeInstanceOf(File);
        expect(sentForm?.get("duration")).toBe("35.5");
        expect(sentForm?.get("strength")).toBe("0.3");
    },
    20_000,
);

fixtureTest(
    "rejects strength without reference_audio or on other models",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);
                return Response.json({ data: [] });
            },
        );

        const referenceAudioUrl =
            "https://media.pollinations.ai/test-reference-audio";
        const multipartBody = new FormData();
        multipartBody.append("model", "stable-audio-3-large");
        multipartBody.append("input", "warm pads");
        multipartBody.append("strength", "0.5");

        for (const [body, message] of [
            [
                JSON.stringify({
                    model: "stable-audio-3-medium",
                    input: "warm pads",
                    strength: 0.5,
                }),
                "strength requires reference_audio",
            ],
            // multipart parses strength too.
            [multipartBody, "strength requires reference_audio"],
            [
                JSON.stringify({
                    model: "elevenmusic",
                    input: "warm pads",
                    reference_audio: referenceAudioUrl,
                    strength: 0.5,
                }),
                "strength is only supported with model=stability-ai/stable-audio-3-medium or stability-ai/stable-audio-3",
            ],
        ] as const) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://staging.gen.pollinations.ai/v1/audio/speech",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${paidApiKey}`,
                            ...(typeof body === "string"
                                ? { "Content-Type": "application/json" }
                                : {}),
                        },
                        body,
                    },
                ),
                withInlineGenerationCoordinator({
                    ...env,
                    FAL_KEY: "test-fal-key",
                    STABILITY_API_KEY: "test-stability-key",
                    ELEVENLABS_API_KEY: "test-eleven-key",
                } as unknown as CloudflareBindings),
                ctx,
            );

            const responseText = await response.text();
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(400);
            expect(JSON.parse(responseText)).toMatchObject({
                error: { message: expect.stringContaining(message) },
            });
        }

        // Rejected before the clip is fetched or any provider is called.
        expect(
            calls.some((url) =>
                [
                    "media.pollinations.ai",
                    "queue.fal.run",
                    "api.stability.ai",
                    "api.elevenlabs.io",
                ].includes(new URL(url).hostname),
            ),
        ).toBe(false);
    },
);

it("lists stable-audio-3-large in audio models", async () => {
    const response = await fetchWorker("/audio/models");

    expect(response.status).toBe(200);
    const models = (await response.json()) as {
        name: string;
        aliases: string[];
        input_modalities?: string[];
    }[];
    const model = models.find(
        (candidate) => candidate.name === "stability-ai/stable-audio-3",
    );
    expect(model?.aliases).toContain("stable-audio-3");
    expect(model?.input_modalities).toEqual(["text", "audio"]);
});

fixtureTest(
    "rejects out-of-range prompt_influence on GET /audio before billing",
    async ({ paidApiKey }) => {
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);
                return Response.json({ data: [] });
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/audio/tick?model=eleven-sfx&prompt_influence=abc",
                { headers: { Authorization: `Bearer ${paidApiKey}` } },
            ),
            withInlineGenerationCoordinator({
                ...env,
                ELEVENLABS_API_KEY: "test-eleven-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(400);
        await waitOnExecutionContext(ctx);
        expect(
            calls.some((url) => new URL(url).hostname === "api.elevenlabs.io"),
        ).toBe(false);
    },
);

fixtureTest(
    "rejects transcription models on OpenAI speech endpoint",
    async ({ apiKey }) => {
        const calls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);

                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }

                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://staging.gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "universal-2",
                    input: "Hello",
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                ELEVENLABS_API_KEY: "should-not-be-used",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message:
                    'Model "universal-2" cannot be used on /v1/audio/speech. Supported endpoints: /v1/audio/transcriptions.',
            },
        });

        await waitOnExecutionContext(ctx);

        expect(
            calls.some((url) => new URL(url).hostname === "api.elevenlabs.io"),
        ).toBe(false);
    },
);

fixtureTest(
    "rejects text-to-speech models on the transcription endpoint",
    async ({ apiKey }) => {
        const formData = new FormData();
        formData.set("model", "elevenlabs");

        const response = await fetchWorker(
            "/v1/audio/transcriptions",
            withInlineGenerationCoordinator({
                ...env,
                // Blank the whisper key so a rejection regression fails here
                // instead of reaching the live provider.
                OVHCLOUD_API_KEY: "",
            } as unknown as CloudflareBindings),
            {
                method: "POST",
                headers: { Authorization: `Bearer ${apiKey}` },
                body: formData,
            },
        );

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message:
                    'Model "elevenlabs" cannot be used on /v1/audio/transcriptions. Supported endpoints: /audio/{text}, /v1/audio/speech, /v1/audio/speech/with-timestamps, /v1/responses, /v1/chat/completions.',
            },
        });
    },
);

fixtureTest(
    "routes GPT Transcribe through Azure with duration usage",
    async ({ paidApiKey: apiKey }) => {
        const endpoint =
            "https://myceli-prod-swedencentral.openai.azure.com/openai/deployments/test-gpt-transcribe/audio/transcriptions?api-version=2025-04-01-preview";
        const calls: string[] = [];

        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                calls.push(request.url);
                if (request.url === endpoint) {
                    expect(request.headers.get("api-key")).toBe(
                        "test-azure-key",
                    );
                    const form = await request.formData();
                    expect(form.get("model")).toBe("gpt-transcribe");
                    expect(form.get("language")).toBe("en");
                    expect(form.get("prompt")).toBe("Pollinations");
                    expect(form.get("file")).toBeInstanceOf(File);
                    return Response.json({
                        text: "hello from Azure",
                        usage: { type: "duration", seconds: 4 },
                    });
                }
                if (
                    request.url.startsWith(
                        "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json",
                    ) ||
                    request.url.startsWith("http://localhost:7181/")
                ) {
                    return Response.json({ data: [] });
                }
                throw new Error(`Unexpected fetch: ${request.url}`);
            },
        );

        const form = new FormData();
        form.set("model", "gpt-transcribe");
        form.set("language", "en");
        form.set("prompt", "Pollinations");
        form.set(
            "file",
            new File(["route-test-audio"], "route-test.wav", {
                type: "audio/wav",
            }),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                "https://staging.gen.pollinations.ai/v1/audio/transcriptions",
                {
                    method: "POST",
                    headers: { Authorization: `Bearer ${apiKey}` },
                    body: form,
                },
            ),
            withInlineGenerationCoordinator({
                ...env,
                AZURE_MYCELI_PROD_SWEDEN_API_KEY: "test-azure-key",
            } as unknown as CloudflareBindings),
            ctx,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("x-model-used")).toBe(
            "openai/gpt-transcribe",
        );
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("4");
        await expect(response.json()).resolves.toEqual({
            text: "hello from Azure",
            usage: { type: "duration", seconds: 4 },
        });
        await waitOnExecutionContext(ctx);
        expect(calls).toContain(endpoint);
    },
);
