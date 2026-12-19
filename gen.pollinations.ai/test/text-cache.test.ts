import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import type { Logger } from "@logtape/logtape";
import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { validator } from "@shared/middleware/validator.ts";
import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { createTestR2Bucket } from "@shared/test/mocks/r2.ts";
import { Hono } from "hono";
import type { RequestIdVariables } from "hono/request-id";
import { describe, expect, it, vi } from "vitest";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { textCache } from "@/middleware/text-cache.ts";
import { generateCacheKey } from "@/utils/text-cache.ts";

it("includes arbitrary agent metadata in cache identity", async () => {
    const request = new Request(
        "https://gen.pollinations.ai/v1/chat/completions",
        { method: "POST" },
    );
    const key = (metadata: Record<string, string>) =>
        generateCacheKey(
            request,
            JSON.stringify({ model: "owner/agent", messages: [], metadata }),
        );
    expect(await key({ model: "one" })).not.toBe(await key({ model: "two" }));
    expect(await key({ custom_key: "one" })).not.toBe(
        await key({ custom_key: "two" }),
    );
    expect(await key({ model: "one", custom_key: "two" })).toBe(
        await key({ custom_key: "two", model: "one" }),
    );
});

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
        Partial<ModelVariables & AuthVariables>;
};

function createTextCacheApp(model?: ModelVariables["model"]) {
    let originHits = 0;
    const app = new Hono<TestEnv>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            c.set("requestId", "test-request");
            if (model) c.set("model", model);
            await next();
        })
        .post(
            "/v1/chat/completions",
            validator("json", CreateChatCompletionRequestSchema),
            textCache,
            async (c) => {
                originHits += 1;
                return new Response(
                    JSON.stringify({
                        originHits,
                        body: await c.req.text(),
                    }),
                    {
                        headers: {
                            "Content-Type": "application/json; charset=utf-8",
                            "x-model-used": "openai-fast",
                            "x-fallback-target": "openai",
                            "x-pollinations-response-format":
                                "audio-with-timestamps",
                            "x-tts-voice": "nova",
                            "x-usage-prompt-text-tokens": "12",
                            "x-moderation-hate-severity": "safe",
                        },
                    },
                );
            },
        )
        .post(
            "/v1/chat/completions/agent",
            (c, next) => {
                // resolveModel scopes agents; each request has its own id.
                c.set("model", {
                    definition: {},
                    cacheScope: "agent:agent-id",
                } as ModelVariables["model"]);
                c.set("requestId", crypto.randomUUID());
                return next();
            },
            textCache,
            async () => {
                originHits += 1;
                return new Response(`agent-hit:${originHits}`, {
                    headers: { "Content-Type": "text/plain" },
                });
            },
        )
        .get("/text/:prompt", textCache, async (c) => {
            originHits += 1;
            return new Response(`hit:${originHits}:${c.req.param("prompt")}`, {
                headers: { "Content-Type": "text/plain" },
            });
        })
        .get("/v1/models", async () => Response.json({ data: [] }));

    return {
        app,
        get originHits() {
            return originHits;
        },
    };
}

function createTextCacheEnv(bucket = createTestR2Bucket()): CloudflareBindings {
    return {
        TEXT_BUCKET: bucket,
    } as unknown as CloudflareBindings;
}

async function dispatch(
    app: Hono<TestEnv>,
    path: string,
    init?: RequestInit,
    env = createTextCacheEnv(),
) {
    const ctx = createExecutionContext();
    const response = await app.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        env,
        ctx,
    );

    return {
        response,
        wait: () => waitOnExecutionContext(ctx),
    };
}

async function consumeAndWait(result: Awaited<ReturnType<typeof dispatch>>) {
    const text = await result.response.text();
    await result.wait();
    return text;
}

function chatInit(body: unknown): RequestInit {
    return {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    };
}

describe("text cache", () => {
    it("misses a failed Chat completion written with the old cache key", async () => {
        const env = createTextCacheEnv();
        const path = "/v1/chat/completions";
        const body = {
            messages: [{ content: "same prompt", role: "user" }],
            model: "openai-fast",
        };
        const legacyKey = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(`POST|${path}||${JSON.stringify(body)}`),
        );
        await env.TEXT_BUCKET.put(
            Array.from(new Uint8Array(legacyKey), (byte) =>
                byte.toString(16).padStart(2, "0"),
            ).join(""),
            JSON.stringify({ choices: [{ finish_reason: "error" }] }),
            { customMetadata: { response_content_type: "application/json" } },
        );
        const { app } = createTextCacheApp();
        const result = await dispatch(app, path, chatInit(body), env);
        expect(result.response.headers.get("X-Cache")).toBe("MISS");
        expect(JSON.parse(await consumeAndWait(result))).toMatchObject({
            originHits: 1,
        });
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
                    "/text/:prompt",
                    textCache,
                    () =>
                        new Response(`origin:${++originHits}`, {
                            headers: { "Content-Type": "text/plain" },
                        }),
                );
            const env = createTextCacheEnv();
            for (const [key, status] of [
                ["one", "MISS"],
                ["two", "MISS"],
                ["one", "HIT"],
            ]) {
                const result = await dispatch(
                    app,
                    "/text/list?model=pruna,flux",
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

    it("shares non-streaming cache identity while keeping SSE separate", async () => {
        const base = {
            model: "openai/gpt-5.4-nano",
            messages: [{ role: "user", content: "cache me" }],
            seed: 7,
        };
        const keyFor = async (body: Record<string, unknown>, query = "") => {
            const request = new Request(
                `https://gen.pollinations.ai/v1/chat/completions${query}`,
                chatInit(body),
            );
            return generateCacheKey(request, await request.clone().text());
        };
        const omitted = await keyFor(base);
        expect(await keyFor({ ...base, stream: false })).toBe(omitted);
        expect(await keyFor({ ...base, stream: null })).toBe(omitted);
        expect(await keyFor(base, "?stream=false")).toBe(omitted);
        const streaming = await keyFor({ ...base, stream: true });
        expect(streaming).not.toBe(omitted);
        // POST response format comes only from the JSON body.
        expect(await keyFor(base, "?stream=true")).toBe(omitted);
        expect(await keyFor({ ...base, stream: false }, "?stream=true")).toBe(
            omitted,
        );
        expect(await keyFor({ ...base, stream: null }, "?stream=true")).toBe(
            omitted,
        );
        expect(await keyFor({ ...base, stream: true }, "?stream=false")).toBe(
            streaming,
        );
    });

    it("partitions managed-agent cache keys by caller API key", async () => {
        const request = new Request(
            "https://gen.pollinations.ai/v1/chat/completions",
            chatInit({
                model: "owner/agent",
                messages: [{ role: "user", content: "hello" }],
            }),
        );
        const body = await request.clone().text();
        const first = await generateCacheKey(
            request,
            body,
            "agent:agent-id:key:key-one",
        );
        const sameCaller = await generateCacheKey(
            request,
            body,
            "agent:agent-id:key:key-one",
        );
        const otherCaller = await generateCacheKey(
            request,
            body,
            "agent:agent-id:key:key-two",
        );

        expect(sameCaller).toBe(first);
        expect(otherCaller).not.toBe(first);
    });

    it("serves cached responses before auth while misses still require auth", async () => {
        let originHits = 0;
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .post(
                "/v1/chat/completions",
                validator("json", CreateChatCompletionRequestSchema),
                textCache,
                async (c, next) => {
                    if (c.req.header("authorization") !== "Bearer test-key") {
                        return Response.json(
                            { error: "Authentication required" },
                            { status: 401 },
                        );
                    }
                    await next();
                },
                async () => {
                    originHits += 1;
                    return Response.json({ originHits });
                },
            );
        const env = createTextCacheEnv();
        const cachedBody = {
            model: "openai-fast",
            messages: [{ role: "user", content: "cached public hit" }],
        };

        const warm = await dispatch(
            app,
            "/v1/chat/completions",
            {
                ...chatInit(cachedBody),
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer test-key",
                },
            },
            env,
        );
        await consumeAndWait(warm);
        expect(warm.response.headers.get("X-Cache")).toBe("MISS");

        const cachedNoAuth = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit(cachedBody),
            env,
        );
        await consumeAndWait(cachedNoAuth);
        expect(cachedNoAuth.response.status).toBe(200);
        expect(cachedNoAuth.response.headers.get("X-Cache")).toBe("HIT");
        expect(originHits).toBe(1);

        const missNoAuth = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [{ role: "user", content: "uncached miss" }],
            }),
            env,
        );
        await consumeAndWait(missNoAuth);
        expect(missNoAuth.response.status).toBe(401);
        expect(originHits).toBe(1);
    });

    it("stops replaying cached text when a fallback checkpoint changes", async () => {
        const env = createTextCacheEnv();
        const path = "/v1/chat/completions";
        const body = {
            model: "openai/gpt-5-nano,qwen/qwen3.8-2.4t-a95b",
            messages: [{ role: "user", content: "same prompt" }],
        };
        const model = {
            requested: body.model,
            resolved: "openai/gpt-5-nano",
            definition: { paidOnly: false },
            fallbackEntries: [
                {
                    id: "qwen/qwen3.8-2.4t-a95b",
                    definition: { paidOnly: false },
                },
            ],
        } as ModelVariables["model"];
        const oldApp = createTextCacheApp(model);
        const warm = await dispatch(oldApp.app, path, chatInit(body), env);
        await consumeAndWait(warm);
        const previous = await dispatch(oldApp.app, path, chatInit(body), env);
        await consumeAndWait(previous);
        expect(previous.response.headers.get("X-Cache")).toBe("HIT");

        const newApp = createTextCacheApp({
            ...model,
            fallbackEntries: model.fallbackEntries?.map((entry) => ({
                ...entry,
                definition: {
                    ...entry.definition,
                    cacheVersion: "correct-checkpoint",
                },
            })),
        });
        const changed = await dispatch(newApp.app, path, chatInit(body), env);
        await consumeAndWait(changed);
        expect(changed.response.headers.get("X-Cache")).toBe("MISS");
        expect(newApp.originHits).toBe(1);
    });

    it("caches chat completions after JSON validation consumed the body", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();
        const body = JSON.stringify({
            model: "openai-fast",
            messages: [{ role: "user", content: "cache me" }],
        });

        const firstCtx = createExecutionContext();
        const first = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
            }),
            env,
            firstCtx,
        );
        expect(await first.json()).toMatchObject({ originHits: 1 });
        await waitOnExecutionContext(firstCtx);

        const secondCtx = createExecutionContext();
        const second = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
            }),
            env,
            secondCtx,
        );
        await waitOnExecutionContext(secondCtx);

        expect(second.headers.get("X-Cache")).toBe("HIT");
        expect(second.headers.get("X-Cache-Type")).toBeNull();
        expect(second.headers.get("Cache-Control")).toBe(
            IMMUTABLE_CACHE_CONTROL,
        );
        expect(second.headers.get("Content-Type")).toBe(
            "application/json; charset=utf-8",
        );
        expect(second.headers.get("x-model-used")).toBe("openai-fast");
        expect(second.headers.get("x-fallback-target")).toBe("openai");
        expect(second.headers.get("x-pollinations-response-format")).toBe(
            "audio-with-timestamps",
        );
        expect(second.headers.get("x-tts-voice")).toBe("nova");
        expect(second.headers.get("x-usage-prompt-text-tokens")).toBe("12");
        expect(second.headers.get("x-moderation-hate-severity")).toBe("safe");
        expect(await second.json()).toMatchObject({ originHits: 1 });
        expect(cache.originHits).toBe(1);
    });

    it("keeps cache headers authoritative on streaming misses", async () => {
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .post("/v1/chat/completions", textCache, () => {
                return new Response("data: [DONE]\n\n", {
                    headers: {
                        "Content-Type": "text/event-stream",
                        "Cache-Control": "no-cache",
                    },
                });
            });

        const result = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [{ role: "user", content: "stream" }],
                stream: true,
            }),
        );
        await consumeAndWait(result);

        expect(result.response.headers.get("Cache-Control")).toBe(
            IMMUTABLE_CACHE_CONTROL,
        );
    });

    it("does not cache accepted responses", async () => {
        let originHits = 0;
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .get("/text/:prompt", textCache, () => {
                originHits += 1;
                return Response.json({ status: "pending" }, { status: 202 });
            });
        const env = createTextCacheEnv();

        const first = await dispatch(app, "/text/test", undefined, env);
        await consumeAndWait(first);
        const second = await dispatch(app, "/text/test", undefined, env);
        await consumeAndWait(second);

        expect(first.response.status).toBe(202);
        expect(second.response.status).toBe(202);
        expect(second.response.headers.get("X-Cache")).not.toBe("HIT");
        expect(originHits).toBe(2);
    });

    it("runs an agent again when the same request repeats", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();
        const init = chatInit({
            model: "owner/agent",
            messages: [{ role: "user", content: "same question" }],
        });

        const first = await dispatch(
            app,
            "/v1/chat/completions/agent",
            init,
            env,
        );
        await consumeAndWait(first);
        const second = await dispatch(
            app,
            "/v1/chat/completions/agent",
            chatInit({
                model: "owner/agent",
                messages: [{ role: "user", content: "same question" }],
            }),
            env,
        );
        await consumeAndWait(second);

        expect(first.response.headers.get("X-Cache")).toBe("MISS");
        expect(second.response.headers.get("X-Cache")).not.toBe("HIT");
        expect(cache.originHits).toBe(2);
    });

    it("treats different POST bodies as different cache entries", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();

        const first = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [{ role: "user", content: "message a" }],
            }),
            env,
        );
        await consumeAndWait(first);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");

        const second = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [{ role: "user", content: "message b" }],
            }),
            env,
        );
        await consumeAndWait(second);

        expect(second.response.headers.get("X-Cache")).toBe("MISS");
        expect(cache.originHits).toBe(2);
    });

    it("caches simple GET text requests", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();

        const first = await dispatch(
            app,
            "/text/cache-test-prompt?model=openai-fast",
            undefined,
            env,
        );
        await consumeAndWait(first);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");

        const second = await dispatch(
            app,
            "/text/cache-test-prompt?model=openai-fast",
            undefined,
            env,
        );
        const body = await consumeAndWait(second);

        expect(second.response.headers.get("X-Cache")).toBe("HIT");
        expect(body).toBe("hit:1:cache-test-prompt");
        expect(cache.originHits).toBe(1);
    });

    it("reuses buffered text after a transient R2 failure", async () => {
        const cache = createTextCacheApp();
        const bucket = createTestR2Bucket();
        const put = vi
            .spyOn(bucket, "put")
            .mockRejectedValueOnce(new Error("put: Internal error (10001)"))
            .mockRejectedValueOnce(new Error("put: Too many requests (10058)"));
        const bindings = createTextCacheEnv(bucket);
        const path = "/text/retry-storage?model=openai-fast";
        const first = await dispatch(cache.app, path, undefined, bindings);
        const body = await consumeAndWait(first);
        expect(put).toHaveBeenCalledTimes(3);
        expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
        expect(put.mock.calls[2]).toEqual(put.mock.calls[0]);
        const replay = await dispatch(cache.app, path, undefined, bindings);
        expect(await consumeAndWait(replay)).toBe(body);
        expect(replay.response.headers.get("x-cache")).toBe("HIT");
        expect(cache.originHits).toBe(1);
    });

    it("serves a cache hit after a transient R2 read failure", async () => {
        const cache = createTextCacheApp();
        const bucket = createTestR2Bucket();
        const bindings = createTextCacheEnv(bucket);
        const path = "/text/retry-read?model=openai-fast";
        const body = await consumeAndWait(
            await dispatch(cache.app, path, undefined, bindings),
        );
        const get = vi
            .spyOn(bucket, "get")
            .mockRejectedValueOnce(
                new Error("get: We encountered an internal error. (10043)"),
            );

        const replay = await dispatch(cache.app, path, undefined, bindings);

        expect(replay.response.status).toBe(200);
        expect(replay.response.headers.get("x-cache")).toBe("HIT");
        expect(await consumeAndWait(replay)).toBe(body);
        expect(get).toHaveBeenCalledTimes(2);
        expect(cache.originHits).toBe(1);
    });

    it("refreshes cached text TTL on aged cache hits", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const bucket = createTestR2Bucket();
        const env = createTextCacheEnv(bucket);
        const path = "/text/ttl-refresh?model=openai-fast";

        const first = await dispatch(app, path, undefined, env);
        await consumeAndWait(first);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");
        expect(bucket.putCount).toBe(1);

        const second = await dispatch(app, path, undefined, env);
        const body = await consumeAndWait(second);

        expect(second.response.headers.get("X-Cache")).toBe("HIT");
        expect(body).toBe("hit:1:ttl-refresh");
        expect(cache.originHits).toBe(1);
        expect(bucket.putCount).toBe(2);
    });

    it("normalizes GET query parameter order for cache keys", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();

        const first = await dispatch(
            app,
            "/text/cache-test-prompt?model=openai-fast&referrer=test",
            undefined,
            env,
        );
        await consumeAndWait(first);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");

        const second = await dispatch(
            app,
            "/text/cache-test-prompt?referrer=test&model=openai-fast",
            undefined,
            env,
        );
        const body = await consumeAndWait(second);

        expect(second.response.headers.get("X-Cache")).toBe("HIT");
        expect(body).toBe("hit:1:cache-test-prompt");
        expect(cache.originHits).toBe(1);
    });

    it("uses different cache keys for streaming and non-streaming chat bodies", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();
        const message = { role: "user", content: "stream split" };

        const nonStreamingFirst = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [message],
                stream: false,
            }),
            env,
        );
        await consumeAndWait(nonStreamingFirst);

        const nonStreamingSecond = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [message],
                stream: false,
            }),
            env,
        );
        await consumeAndWait(nonStreamingSecond);

        const streamingFirst = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [message],
                stream: true,
            }),
            env,
        );
        await consumeAndWait(streamingFirst);

        const streamingSecond = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [message],
                stream: true,
            }),
            env,
        );
        await consumeAndWait(streamingSecond);

        expect(nonStreamingSecond.response.headers.get("X-Cache")).toBe("HIT");
        expect(streamingSecond.response.headers.get("X-Cache")).toBe("HIT");
        expect(nonStreamingSecond.response.headers.get("X-Cache-Key")).not.toBe(
            streamingSecond.response.headers.get("X-Cache-Key"),
        );
        expect(cache.originHits).toBe(2);
    });

    it("generates fresh results for seed -1 even when request IDs repeat", async () => {
        const cache = createTextCacheApp();
        const { app } = cache;
        const env = createTextCacheEnv();

        const firstPost = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [{ role: "user", content: "random post" }],
                seed: -1,
            }),
            env,
        );
        await consumeAndWait(firstPost);

        const secondPost = await dispatch(
            app,
            "/v1/chat/completions",
            chatInit({
                model: "openai-fast",
                messages: [{ role: "user", content: "random post" }],
                seed: -1,
            }),
            env,
        );
        await consumeAndWait(secondPost);

        const firstGet = await dispatch(
            app,
            "/text/random?model=openai-fast&seed=-1",
            undefined,
            env,
        );
        await consumeAndWait(firstGet);

        const secondGet = await dispatch(
            app,
            "/text/random?model=openai-fast&seed=-1",
            undefined,
            env,
        );
        await consumeAndWait(secondGet);

        expect(firstPost.response.headers.get("X-Cache")).toBe("MISS");
        expect(secondPost.response.headers.get("X-Cache")).toBe("MISS");
        expect(firstGet.response.headers.get("X-Cache")).toBe("MISS");
        expect(secondGet.response.headers.get("X-Cache")).toBe("MISS");
        expect(cache.originHits).toBe(4);
        for (const result of [firstPost, secondPost, firstGet, secondGet]) {
            expect(result.response.headers.get("Cache-Control")).toBe(
                "private, no-store",
            );
        }
    });

    it.each([
        ["responses", 'event: error\ndata: {"type":"error"}\n\n'],
        ["chat", 'data: {"error":{"code":"usage_missing"}}\n\n'],
        [
            "multiline",
            'data: {\ndata: "error":{"code":"usage_missing"}\ndata: }\n\n',
        ],
        [
            "CR-only",
            'data: {"choices":[{"delta":{"content":"partial"}}]}\r\rdata: {"error":{"code":"usage_missing"}}\r\r',
        ],
        [
            "multiline finish reason",
            'data: {\ndata: "choices":[{"finish_reason":"error"}]\ndata: }\n\n',
        ],
        ["bare error event", "event: error\n\n"],
    ])("does not cache SSE protocol errors: %s", async (_name, body) => {
        let originHits = 0;
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .get("/sse", textCache, () => {
                originHits += 1;
                return new Response(body, {
                    headers: { "Content-Type": "text/event-stream" },
                });
            });
        const env = createTextCacheEnv();
        const first = await dispatch(app, "/sse", undefined, env);
        await consumeAndWait(first);
        const second = await dispatch(app, "/sse", undefined, env);
        await consumeAndWait(second);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");
        expect(second.response.headers.get("X-Cache")).toBe("MISS");
        expect(originHits).toBe(2);
    });

    it("caches chat streams without output like any other answer", async () => {
        const body = [
            '{"choices":[{"delta":{"role":"assistant","content":""}}]}',
            '{"choices":[{"delta":{"reasoning_content":"thinking"}}]}',
            '{"choices":[{"delta":{"content_blocks":[{"delta":{"thinking":"more"}}]}}]}',
            '{"choices":[{"delta":{},"finish_reason":"length"}]}',
            '{"choices":[],"usage":{"completion_tokens":16}}',
            "[DONE]",
        ]
            .map((data) => `data: ${data}\n\n`)
            .join("");
        let originHits = 0;
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                await next();
            })
            .get("/empty", textCache, () => {
                originHits += 1;
                return new Response(body, {
                    headers: { "Content-Type": "text/event-stream" },
                });
            });
        const env = createTextCacheEnv();

        const first = await dispatch(app, "/empty", undefined, env);
        expect(await consumeAndWait(first)).toBe(body);
        const second = await dispatch(app, "/empty", undefined, env);
        expect(await consumeAndWait(second)).toBe(body);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");
        expect(second.response.headers.get("X-Cache")).toBe("HIT");
        expect(originHits).toBe(1);
    });

    it("does not add text cache headers to routes without cache middleware", async () => {
        const { app } = createTextCacheApp();
        const response = await dispatch(app, "/v1/models");

        await consumeAndWait(response);
        expect(response.response.headers.get("X-Cache")).toBeNull();
    });
});
