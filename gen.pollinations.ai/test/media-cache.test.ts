import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Logger } from "@logtape/logtape";
import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { createTestR2Bucket } from "@shared/test/mocks/r2.ts";
import { Hono } from "hono";
import type { RequestIdVariables } from "hono/request-id";
import { describe, expect, it, vi } from "vitest";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { GenerationCacheVariables } from "@/middleware/generation-cache.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import { audioCache, imageCache } from "@/middleware/media-cache.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { generateCacheKey } from "@/utils/media-cache.ts";
import { MediaUpload } from "../../media.pollinations.ai/src/media-upload.ts";

const testLog = {
    getChild: () => testLog,
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as Logger;

type TestEnv = {
    Bindings: CloudflareBindings;
    Variables: LoggerVariables &
        RequestIdVariables &
        GenerationCacheVariables &
        Partial<ModelVariables & AuthVariables>;
};

type MediaCache = typeof imageCache;

function createMediaCacheApp(cache: MediaCache, contentType: string) {
    let originHits = 0;
    const app = new Hono<TestEnv>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            c.set("requestId", "test-request");
            await next();
        })
        .get(
            "/media/:prompt",
            cache,
            async (c, next) => {
                if (c.req.header("authorization") !== "Bearer test-key") {
                    return new Response("Authentication required", {
                        status: 401,
                    });
                }
                await next();
            },
            async () => {
                originHits += 1;
                return new Response(`origin:${originHits}`, {
                    headers: { "Content-Type": contentType },
                });
            },
        );

    return {
        app,
        get originHits() {
            return originHits;
        },
    };
}

function createMediaCacheEnv(
    bucket = createTestR2Bucket(),
): CloudflareBindings {
    const mediaCtx = createExecutionContext();
    return {
        MEDIA: new MediaUpload(mediaCtx, {
            MEDIA_BUCKET: bucket,
            DB: env.DB,
            MAX_FILE_SIZE: "104857600",
        }),
        mediaCtx,
        MEDIA_LIBRARY_RECEIPTS: { send: vi.fn() },
    } as unknown as CloudflareBindings;
}

async function dispatch(
    app: Hono<TestEnv>,
    path: string,
    init?: RequestInit,
    env = createMediaCacheEnv(),
) {
    const ctx = createExecutionContext();
    const response = await app.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        env,
        ctx,
    );

    return {
        response,
        wait: () =>
            Promise.all([
                waitOnExecutionContext(ctx),
                waitOnExecutionContext(
                    (env as CloudflareBindings & { mediaCtx: ExecutionContext })
                        .mediaCtx,
                ),
            ]),
    };
}

async function consumeAndWait(result: Awaited<ReturnType<typeof dispatch>>) {
    const text = await result.response.text();
    await result.wait();
    return text;
}

describe("media cache", () => {
    it("ignores caller-supplied internal cache fields on public media reads", async () => {
        const { app } = createMediaCacheApp(imageCache, "image/png");
        const env = createMediaCacheEnv();
        const path = "/media/example?model=flux";
        const first = await dispatch(
            app,
            path,
            {
                headers: { authorization: "Bearer test-key" },
            },
            env,
        );
        expect(await consumeAndWait(first)).toBe("origin:1");

        const replay = await dispatch(
            app,
            `${path}&__caller_list_key=one&__caller_list_key=two&__request_body=ignored&__model_cache=ignored`,
            undefined,
            env,
        );
        expect(await consumeAndWait(replay)).toBe("origin:1");
        expect(replay.response.headers.get("X-Cache")).toBe("HIT");
    });

    it.each(["key", "session"])(
        "caches caller lists per %s while repeats by the same caller rejoin",
        async (mode) => {
            let originHits = 0;
            const app = new Hono<TestEnv>()
                .use("*", async (c, next) => {
                    c.set("log", testLog);
                    c.set("requestId", "same-request");
                    c.set("model", {
                        requested: "pruna,flux",
                        resolved: "pruna",
                        definition: {},
                    } as ModelVariables["model"]);
                    c.set("auth", {
                        apiKey:
                            mode === "key"
                                ? { id: c.req.header("x-test-caller") }
                                : undefined,
                        user:
                            mode === "session"
                                ? { id: c.req.header("x-test-caller") }
                                : undefined,
                        requireModelAccess: () => {},
                    } as AuthVariables["auth"]);
                    await next();
                })
                .get(
                    "/media/:prompt",
                    imageCache,
                    () =>
                        new Response(`origin:${++originHits}`, {
                            headers: { "Content-Type": "image/png" },
                        }),
                );
            const env = createMediaCacheEnv();
            for (const [key, status] of [
                ["one", "MISS"],
                ["two", "MISS"],
                ["one", "HIT"],
            ]) {
                const result = await dispatch(
                    app,
                    "/media/list?model=pruna,flux",
                    {
                        headers: { "x-test-caller": key },
                    },
                    env,
                );
                expect(
                    result.response.status,
                    await result.response.clone().text(),
                ).toBe(200);
                await consumeAndWait(result);
                expect(result.response.headers.get("X-Cache")).toBe(status);
                expect(result.response.headers.get("Cache-Control")).toBe(
                    "private, no-store",
                );
            }
            expect(originHits).toBe(2);
        },
    );

    it.each(["pruna,flux", "community/owner/primary"])(
        "misses the cached answer for %s when the key loses a model",
        async (requested) => {
            let originHits = 0;
            const callerList = requested.includes(",");
            let permitted = callerList
                ? ["pruna", "flux"]
                : [requested, "flux"];
            const app = new Hono<TestEnv>()
                .use("*", async (c, next) => {
                    c.set("log", testLog);
                    c.set("requestId", "same-request");
                    // resolveModel drops the models the key may no longer use.
                    const [resolved, ...alternates] = permitted;
                    c.set("model", {
                        requested,
                        filteredFallbacks:
                            !callerList && alternates.length === 0,
                        resolved,
                        definition: {},
                        fallbackEntries: alternates.map((id) => ({
                            id,
                            definition: {},
                        })),
                    } as unknown as ModelVariables["model"]);
                    c.set("auth", {
                        apiKey: { id: c.req.header("x-test-caller") },
                        requireModelAccess: () => {},
                    } as AuthVariables["auth"]);
                    await next();
                })
                .get(
                    "/media/:prompt",
                    imageCache,
                    (c) =>
                        new Response(
                            `${c.var.model?.resolved}:${++originHits}`,
                            {
                                headers: { "Content-Type": "image/png" },
                            },
                        ),
                );
            const env = createMediaCacheEnv();
            const request = (key = "key-1") =>
                dispatch(
                    app,
                    `/media/list?model=${requested}`,
                    { headers: { "x-test-caller": key } },
                    env,
                );

            const first = await request();
            expect(await consumeAndWait(first)).toBe(`${permitted[0]}:1`);
            permitted = callerList ? ["flux"] : [requested];
            const second = await request();
            expect(await consumeAndWait(second)).toBe(`${permitted[0]}:2`);
            expect(second.response.headers.get("X-Cache")).toBe("MISS");
            if (!callerList) {
                const shared = await request("key-2");
                expect(await consumeAndWait(shared)).toBe(`${permitted[0]}:2`);
                expect(shared.response.headers.get("X-Cache")).toBe("HIT");
            }
        },
    );

    it("uses an opaque full-request hash, including long prompt suffixes", async () => {
        const prefix = "x".repeat(2000);
        const first = await generateCacheKey(
            new URL(
                `https://gen.pollinations.ai/image/${prefix}first?model=flux&key=secret`,
            ),
        );
        const second = await generateCacheKey(
            new URL(
                `https://gen.pollinations.ai/image/${prefix}second?model=flux`,
            ),
        );
        expect(first).toMatch(/^[a-f0-9]{64}$/);
        expect(second).not.toBe(first);
        expect(first).toBe(
            await generateCacheKey(
                new URL(
                    `https://gen.pollinations.ai/image/${prefix}first?key=different&model=flux`,
                ),
            ),
        );
    });
    it("separates cache entries when a model's cache version changes", async () => {
        const url = new URL(
            "https://gen.pollinations.ai/video/a%20paper%20boat?model=veo",
        );
        const unversioned = await generateCacheKey(url);
        expect(await generateCacheKey(url, undefined, [], undefined)).toBe(
            unversioned,
        );
        const versioned = await generateCacheKey(url, undefined, [], "v2");
        expect(versioned).not.toBe(unversioned);
        expect(await generateCacheKey(url, undefined, [], "v3")).not.toBe(
            versioned,
        );
    });

    it("coordinates audio cache misses like other finite media", async () => {
        let coordinated = false;
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .get("/audio/:text", audioCache, (c) => {
                coordinated = c.var.generationCache !== undefined;
                return new Response("audio", {
                    headers: { "Content-Type": "audio/mpeg" },
                });
            });

        const result = await dispatch(
            app,
            "/audio/hello",
            undefined,
            createMediaCacheEnv(),
        );
        expect(await consumeAndWait(result)).toBe("audio");
        expect(coordinated).toBe(true);
    });

    it.each([
        { label: "image", cache: imageCache, contentType: "image/png" },
        {
            label: "SVG",
            cache: imageCache,
            contentType: "image/svg+xml",
        },
        { label: "audio", cache: audioCache, contentType: "audio/mpeg" },
    ])(
        "serves cached $label responses before auth while misses still require auth",
        async ({ cache, contentType }) => {
            const media = createMediaCacheApp(cache, contentType);
            const env = createMediaCacheEnv();

            const warm = await dispatch(
                media.app,
                "/media/cached-hit",
                {
                    headers: { Authorization: "Bearer test-key" },
                },
                env,
            );
            expect(await consumeAndWait(warm)).toBe("origin:1");

            const cachedNoAuth = await dispatch(
                media.app,
                "/media/cached-hit",
                undefined,
                env,
            );
            expect(await consumeAndWait(cachedNoAuth)).toBe("origin:1");
            expect(cachedNoAuth.response.status).toBe(200);
            expect(cachedNoAuth.response.headers.get("X-Cache")).toBe("HIT");
            expect(cachedNoAuth.response.headers.get("Cache-Control")).toBe(
                IMMUTABLE_CACHE_CONTROL,
            );
            expect(media.originHits).toBe(1);

            const missNoAuth = await dispatch(
                media.app,
                "/media/uncached-miss",
                undefined,
                env,
            );
            expect(await consumeAndWait(missNoAuth)).toBe(
                "Authentication required",
            );
            expect(missNoAuth.response.status).toBe(401);
            expect(media.originHits).toBe(1);
        },
    );

    it("excludes cache-control query parameters case-insensitively", async () => {
        const media = createMediaCacheApp(imageCache, "image/png");
        const env = createMediaCacheEnv();

        const warm = await dispatch(
            media.app,
            "/media/case-insensitive?Key=secret&NoFeed=true&Stream=true",
            { headers: { Authorization: "Bearer test-key" } },
            env,
        );
        expect(await consumeAndWait(warm)).toBe("origin:1");

        const cached = await dispatch(
            media.app,
            "/media/case-insensitive",
            undefined,
            env,
        );
        expect(await consumeAndWait(cached)).toBe("origin:1");
        expect(cached.response.headers.get("X-Cache")).toBe("HIT");
        expect(media.originHits).toBe(1);
    });

    it("preserves SVG content and browser safety headers on cache hits", async () => {
        const svgHeaders = {
            "Content-Type": "image/svg+xml",
            "Content-Disposition": 'inline; filename="vector.svg"',
            "Content-Security-Policy":
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            "X-Content-Type-Options": "nosniff",
            "X-Fallback-Target": "fallback-model",
        };
        let originHits = 0;
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .get("/media/:prompt", imageCache, async () => {
                originHits += 1;
                return new Response("<svg/>", { headers: svgHeaders });
            });
        const env = createMediaCacheEnv();

        const miss = await dispatch(app, "/media/vector", undefined, env);
        expect(await consumeAndWait(miss)).toBe("<svg/>");

        const hit = await dispatch(app, "/media/vector", undefined, env);
        expect(await consumeAndWait(hit)).toBe("<svg/>");
        expect(hit.response.headers.get("X-Cache")).toBe("HIT");
        expect(hit.response.headers.get("Content-Type")).toBe("image/svg+xml");
        expect(hit.response.headers.get("Content-Disposition")).toBe(
            svgHeaders["Content-Disposition"],
        );
        expect(hit.response.headers.get("Content-Security-Policy")).toBe(
            svgHeaders["Content-Security-Policy"],
        );
        expect(hit.response.headers.get("X-Content-Type-Options")).toBe(
            "nosniff",
        );
        expect(hit.response.headers.get("X-Fallback-Target")).toBe(
            "fallback-model",
        );
        expect(originHits).toBe(1);
    });

    it("preserves generation metadata on media cache hits", async () => {
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .get(
                "/media/:prompt",
                audioCache,
                () =>
                    new Response("audio", {
                        headers: {
                            "Content-Type": "audio/wav",
                            "X-Model-Used": "qwen-tts",
                            "X-TTS-Voice": "Serena",
                            "X-Usage-Completion-Audio-Tokens": "10",
                            "X-Generation-Id": "gen-fish-test",
                            "Song-Id": "song-test",
                            "X-ElevenLabs-Song-Id": "song-test",
                            "X-Safety-Applied": "prompt",
                            "Authorization": "Bearer must-not-be-stored",
                            "Set-Cookie": "session=must-not-be-stored",
                            "X-Request-Id": "original-request",
                            "Access-Control-Allow-Origin":
                                "https://caller.test",
                            "Cache-Control": "private, no-store",
                        },
                    }),
            );
        const env = createMediaCacheEnv();

        const warm = await dispatch(app, "/media/metadata", undefined, env);
        await consumeAndWait(warm);
        const hit = await dispatch(app, "/media/metadata", undefined, env);
        await consumeAndWait(hit);

        expect(hit.response.headers.get("X-Model-Used")).toBe("qwen-tts");
        expect(hit.response.headers.get("X-TTS-Voice")).toBe("Serena");
        expect(
            hit.response.headers.get("X-Usage-Completion-Audio-Tokens"),
        ).toBe("10");
        for (const [name, value] of Object.entries({
            "X-Generation-Id": "gen-fish-test",
            "Song-Id": "song-test",
            "X-ElevenLabs-Song-Id": "song-test",
            "X-Safety-Applied": "prompt",
        })) {
            expect(hit.response.headers.get(name)).toBe(value);
        }
        const stored = await env.MEDIA.get(
            await generateCacheKey(
                new URL("https://gen.pollinations.ai/media/metadata"),
            ),
        );
        expect(stored).not.toBeNull();
        for (const name of [
            "Authorization",
            "Set-Cookie",
            "X-Request-Id",
            "Access-Control-Allow-Origin",
        ]) {
            expect(warm.response.headers.has(name)).toBe(true);
            expect(hit.response.headers.has(name)).toBe(false);
            expect(stored?.headers.has(name)).toBe(false);
        }
        expect(stored?.headers.get("Cache-Control")).toBe(
            IMMUTABLE_CACHE_CONTROL,
        );
        await stored?.arrayBuffer();
    });

    it("refreshes cached media TTL on aged cache hits", async () => {
        const media = createMediaCacheApp(imageCache, "image/png");
        const bucket = createTestR2Bucket();
        const env = createMediaCacheEnv(bucket);
        const path = "/media/ttl-refresh";

        const warm = await dispatch(
            media.app,
            path,
            {
                headers: { Authorization: "Bearer test-key" },
            },
            env,
        );
        expect(await consumeAndWait(warm)).toBe("origin:1");
        expect(bucket.putCount).toBe(1);

        const cached = await dispatch(media.app, path, undefined, env);
        expect(await consumeAndWait(cached)).toBe("origin:1");
        expect(cached.response.headers.get("X-Cache")).toBe("HIT");
        expect(media.originHits).toBe(1);
        expect(bucket.putCount).toBe(2);
    });
});
