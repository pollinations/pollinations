import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import type { Logger } from "@logtape/logtape";
import {
    type ErrorVariables,
    errorCategory,
    handleError,
} from "@shared/error.ts";
import stableStringify from "fast-json-stable-stringify";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { RequestIdVariables } from "hono/request-id";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import {
    CACHE_READ_RETRY_DELAYS_MS,
    cacheFailureFields,
    createGenerationCache,
    type GenerationCacheAdapter,
    type GenerationCacheVariables,
    prepareGenerationRequest,
} from "@/middleware/generation-cache.ts";
import {
    deduplicateGeneration,
    type GenerationJob,
} from "@/middleware/generation-deduplication.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";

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
        ErrorVariables &
        RequestIdVariables &
        AuthVariables &
        BalanceVariables &
        GenerationCacheVariables & {
            safetyScanSettled?: boolean;
            track: { streamRequested: boolean };
            formData?: FormData;
        };
};

/** What the coordinator receives: the job and its body stream. */
type ReceivedJob = GenerationJob & { body?: ReadableStream<Uint8Array> };

function executionContext(): ExecutionContext {
    return {
        waitUntil() {},
        passThroughOnException() {},
    } as unknown as ExecutionContext;
}

function createAdapter(cache: Map<string, string>): GenerationCacheAdapter {
    return {
        storage: "text",
        label: "test-cache",
        getKey: () => "same-request",
        get: async (_c, key) => {
            const body = cache.get(key);
            return body
                ? new Response(body, { headers: { "X-Cache": "HIT" } })
                : null;
        },
        shouldCache: (response) => response.ok,
        capture: (_c, key, response) => ({
            response,
            write: Promise.resolve().then(() => {
                cache.set(key, "origin");
            }),
        }),
    };
}

function createApp(
    adapter: GenerationCacheAdapter,
    stream = false,
    executorBody?: string,
    apiKeyId = "key-1",
) {
    let preflights = 0;
    let originHits = 0;
    const app = new Hono<TestEnv>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            c.set("requestId", "request-1");
            c.set("balance", {
                getBalance: async () => ({
                    tierBalance: 1,
                    packBalance: 2,
                }),
                balanceCheckResult: {
                    selectedMeterId: "local:tier",
                    selectedMeterSlug: "v1:meter:tier",
                    balances: { "v1:meter:tier": 1, "v1:meter:pack": 2 },
                },
            });
            c.set("track", { streamRequested: stream });
            if (executorBody) {
                c.set("generationRequestBody", executorBody);
                c.set("safetyScanSettled", true);
            }
            c.set("auth", {
                user: { id: "user-1", tier: "seed" } as never,
                apiKey: { id: apiKeyId, rawKey: "pk-secret" },
                requireUser: () => ({ id: "user-1", tier: "seed" }) as never,
                requireModelAccess: () => {},
            });
            await next();
        })
        .all(
            "/generate",
            createGenerationCache(adapter),
            async (_c, next) => {
                preflights += 1;
                await next();
            },
            deduplicateGeneration,
            () => {
                originHits += 1;
                return new Response("origin");
            },
        );
    return {
        app,
        get preflights() {
            return preflights;
        },
        get originHits() {
            return originHits;
        },
    };
}

describe("generation request deduplication", () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("authorizes every caller but starts one detached generation", async () => {
        const cache = new Map<string, string>();
        const jobs: ReceivedJob[] = [];
        let active: Promise<void> | undefined;
        let owners = 0;
        const coordinator = {
            async startAndWait(
                head: GenerationJob,
                body?: ReadableStream<Uint8Array>,
            ) {
                jobs.push({ ...head, body });
                if (!active) {
                    owners += 1;
                    active = Promise.resolve().then(() => {
                        cache.set("same-request", "generated-once");
                    });
                }
                await active;
                return { status: "cached" as const };
            },
        };
        const generation = createApp(
            createAdapter(cache),
            false,
            JSON.stringify({
                model: "resolved-model",
                prompt: "hello",
                seed: 123,
                key: "body-secret",
            }),
        );
        const bindings = {
            GENERATION_COORDINATOR: { getByName: () => coordinator },
        } as unknown as CloudflareBindings;
        const request = () =>
            new Request(
                "https://gen.pollinations.ai/generate?model=test&key=query-secret",
                {
                    method: "POST",
                    headers: {
                        Authorization: "Bearer header-secret",
                        "Proxy-Authorization": "Basic proxy-secret",
                        "X-API-Key": "header-api-key-secret",
                        "CF-Connecting-IP": "203.0.113.42",
                        "Content-Type": "application/json",
                        "X-Forwarded-Host": "gen.pollinations.ai",
                        "X-Original-Client-IP": "203.0.113.42",
                        "X-Custom-Option": "caller-setting",
                        Cookie: "session=test-cookie",
                        Cookie2: "legacy-session=test-cookie",
                    },
                    body: JSON.stringify({
                        model: "test",
                        prompt: "hello",
                        key: "body-secret",
                    }),
                },
            );

        const [owner, joiner] = await Promise.all([
            generation.app.fetch(request(), bindings, executionContext()),
            generation.app.fetch(request(), bindings, executionContext()),
        ]);

        expect(await owner.text()).toBe("generated-once");
        expect(await joiner.text()).toBe("generated-once");
        expect(generation.preflights).toBe(2);
        expect(generation.originHits).toBe(0);
        expect(owners).toBe(1);
        expect(owner.headers.get("X-Cache-Type")).toBeNull();
        expect(joiner.headers.get("X-Cache-Type")).toBeNull();
        expect(owner.headers.get("X-Cache")).toBe("HIT");
        expect(joiner.headers.get("X-Cache")).toBe("HIT");
        expect(jobs[0].request.url).toBe(
            "https://gen.pollinations.ai/generate?model=test",
        );
        const replayHeaders = new Headers(jobs[0].request.headers);
        expect(replayHeaders.get("authorization")).toBeNull();
        expect(replayHeaders.get("x-api-key")).toBeNull();
        expect(replayHeaders.get("cookie")).toBeNull();
        expect(replayHeaders.get("cookie2")).toBeNull();
        expect(replayHeaders.get("proxy-authorization")).toBeNull();
        expect(jobs[0].request.headers).toEqual(
            expect.arrayContaining([
                ["cf-connecting-ip", "203.0.113.42"],
                ["x-forwarded-host", "gen.pollinations.ai"],
                ["x-original-client-ip", "203.0.113.42"],
                ["x-custom-option", "caller-setting"],
            ]),
        );
        expect(jobs[0].auth.apiKey).not.toHaveProperty("rawKey");
        expect(jobs[0].requestId).toBe("request-1");
        expect(jobs[0].balanceCheckResult.balances).toEqual({
            "v1:meter:tier": 1,
            "v1:meter:pack": 2,
        });
        expect(jobs[0].safetyScanSettled).toBe(true);
        expect(await new Response(jobs[0].body).text()).toBe(
            JSON.stringify({
                model: "resolved-model",
                prompt: "hello",
                seed: 123,
                key: "body-secret",
            }),
        );
    });

    it("replays HEAD as GET so the executor caches a body", async () => {
        const cache = new Map<string, string>();
        let job: GenerationJob | undefined;
        const generation = createApp(createAdapter(cache));
        const bindings = {
            GENERATION_COORDINATOR: {
                getByName: () => ({
                    startAndWait: async (head: GenerationJob) => {
                        job = head;
                        cache.set("same-request", "generated");
                        return { status: "cached" as const };
                    },
                }),
            },
        } as unknown as CloudflareBindings;

        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate?model=test", {
                method: "HEAD",
            }),
            bindings,
            executionContext(),
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("");
        expect(job?.request.method).toBe("GET");
    });

    it("reports a fresh generation as a MISS and saves it only once", async () => {
        const cache = new Map<string, string>();
        const adapter = createAdapter(cache);
        const capture = vi.spyOn(adapter, "capture");
        const coordinator = {
            async startAndWait() {
                cache.set("same-request", "generated");
                return { status: "generated" as const };
            },
        };
        const bindings = {
            GENERATION_COORDINATOR: { getByName: () => coordinator },
        } as unknown as CloudflareBindings;

        const response = await createApp(adapter).app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            bindings,
            executionContext(),
        );

        expect(await response.text()).toBe("generated");
        expect(response.headers.get("X-Cache")).toBe("MISS");
        // The detached executor already saved it; the outer cache must not.
        expect(capture).not.toHaveBeenCalled();
    });

    it("preserves raw JSON and binary request bodies", async () => {
        for (const body of [
            new TextEncoder().encode(
                ' { "key": "body-secret", "custom": 42 }\n',
            ),
            new Uint8Array([0, 255, 128, 1]),
        ]) {
            const cache = new Map<string, string>();
            const generation = createApp(createAdapter(cache));
            let job: ReceivedJob | undefined;
            const bindings = {
                GENERATION_COORDINATOR: {
                    getByName: () => ({
                        startAndWait: async (
                            head: GenerationJob,
                            stream?: ReadableStream<Uint8Array>,
                        ) => {
                            job = { ...head, body: stream };
                            cache.set("same-request", "generated");
                            return { status: "cached" as const };
                        },
                    }),
                },
            } as unknown as CloudflareBindings;
            const response = await generation.app.fetch(
                new Request("https://gen.pollinations.ai/generate", {
                    method: "POST",
                    body,
                }),
                bindings,
                executionContext(),
            );
            expect(await response.text()).toBe("generated");
            expect(
                new Uint8Array(await new Response(job?.body).arrayBuffer()),
            ).toEqual(body);
        }
    });

    it("keeps JSON intact but excludes credentials from cache identity", async () => {
        const body = ' { "key": "body-secret", "custom": 42 }\n';
        const app = new Hono<TestEnv>().post(
            "/generate",
            prepareGenerationRequest,
            (c) =>
                c.json({
                    body: c.var.generationRequestBody,
                    identity: c.var.generationCacheBody,
                }),
        );
        const response = await app.request("/generate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
        });
        expect(await response.json()).toEqual({
            body,
            identity: '{"custom":42}',
        });
    });

    it("leaves explicit streams on the direct request path", async () => {
        const cache = new Map<string, string>();
        let starts = 0;
        const generation = createApp(createAdapter(cache), true);
        const bindings = {
            GENERATION_COORDINATOR: {
                getByName: () => ({
                    startAndWait: async () => {
                        starts += 1;
                        return { status: "cached" };
                    },
                }),
            },
        } as unknown as CloudflareBindings;

        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            bindings,
            executionContext(),
        );

        expect(await response.text()).toBe("origin");
        expect(starts).toBe(0);
        expect(generation.originHits).toBe(1);
    });

    it("generates a stream uncached without retrying a failed lookup", async () => {
        const adapter = createAdapter(new Map());
        const get = vi
            .spyOn(adapter, "get")
            .mockRejectedValue(
                new Error("get: We encountered an internal error. (10001)"),
            );
        const generation = createApp(adapter, true);

        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            {} as CloudflareBindings,
            executionContext(),
        );

        expect(await response.text()).toBe("origin");
        expect(get).toHaveBeenCalledTimes(1);
        expect(generation.originHits).toBe(1);
    });

    it("replays all multipart fields while excluding credentials from cache identity", async () => {
        const cache = new Map<string, string>();
        const jobs: ReceivedJob[] = [];
        const adapter = createAdapter(cache);
        adapter.getKey = (c) => c.var.generationCacheBody ?? "";
        const { app } = createApp(adapter);
        app.post(
            "/upload",
            prepareGenerationRequest,
            createGenerationCache(adapter),
            deduplicateGeneration,
        );
        const bindings = {
            GENERATION_COORDINATOR: {
                getByName: () => ({
                    startAndWait: async (
                        head: GenerationJob,
                        body?: ReadableStream<Uint8Array>,
                    ) => {
                        const job = { ...head, body };
                        jobs.push(job);
                        cache.set(job.cache.key, "generated");
                        return { status: "cached" as const };
                    },
                }),
            },
        } as unknown as CloudflareBindings;
        const form = new FormData();
        form.append("model", "voice-transform");
        form.append("key", "body-secret");
        form.append(
            "audio",
            new File([new Uint8Array([1, 2, 3])], "voice.wav", {
                type: "audio/wav",
            }),
        );

        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/upload", {
                method: "POST",
                body: form,
            }),
            bindings,
            executionContext(),
        );

        expect(await response.text()).toBe("generated");
        expect(jobs).toHaveLength(1);
        const [job] = jobs;
        const contentType = new Headers(job.request.headers).get(
            "content-type",
        );
        expect(contentType).toContain("multipart/form-data; boundary=");
        const replayed = await new Request(job.request.url, {
            ...job.request,
            body: job.body,
        }).formData();
        expect(replayed.get("key")).toBe("body-secret");
        // Cache identity: each file's SHA-256, name and type, without the key.
        expect(job.cache.key).toBe(
            stableStringify({
                model: ["voice-transform"],
                audio: [
                    {
                        file: "voice.wav",
                        type: "audio/wav",
                        hash: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
                    },
                ],
            }),
        );
        expect(replayed.get("model")).toBe("voice-transform");
        const audio = replayed.get("audio");
        expect(audio).toBeInstanceOf(File);
        expect(new Uint8Array(await (audio as File).arrayBuffer())).toEqual(
            new Uint8Array([1, 2, 3]),
        );
    });

    it("shares a running generation only between requests with the same key", async () => {
        const names: string[] = [];
        const bindings = {
            GENERATION_COORDINATOR: {
                getByName: (name: string) => {
                    names.push(name);
                    return {
                        startAndWait: async () => ({
                            status: "uncached" as const,
                            body: "generated",
                            headers: [],
                        }),
                    };
                },
            },
        } as unknown as CloudflareBindings;
        const adapter = createAdapter(new Map());
        for (const keyId of ["key-1", "key-1", "key-2"])
            await createApp(adapter, false, undefined, keyId).app.fetch(
                new Request("https://gen.pollinations.ai/generate"),
                bindings,
                executionContext(),
            );

        expect(names[0]).toBe(names[1]);
        expect(names[2]).not.toBe(names[0]);
    });

    it("fails closed when the coordinator binding is missing", async () => {
        const generation = createApp(createAdapter(new Map()));

        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            {} as CloudflareBindings,
            executionContext(),
        );

        expect(response.status).toBe(503);
        expect(await response.text()).toBe(
            "Generation coordination is unavailable",
        );
        expect(generation.originHits).toBe(0);
    });

    it.each([
        [402, "INSUFFICIENT_BALANCE"],
        [422, "content_policy_violation"],
        [429, "community_model_rate_limit"],
        [429, "rate_limit_exceeded"],
        [502, "upstream_error"],
    ])(
        "replays a joined %s %s without another execution",
        async (status, code) => {
            const generation = createApp(createAdapter(new Map()));
            const payload = {
                error: {
                    code,
                    ...(status === 502 && { fixUrl: "/edit-key?id=own-key" }),
                },
            };
            const startAndWait = vi.fn(async () => ({
                status: "failed",
                error: {
                    httpStatus: status,
                    skippedPaidFallback: status === 502,
                    headers: [
                        ["content-type", "application/json"],
                        ["retry-after", "30"],
                    ],
                    body: new TextEncoder().encode(JSON.stringify(payload)),
                },
            }));
            const bindings = {
                GENERATION_COORDINATOR: { getByName: () => ({ startAndWait }) },
            } as unknown as CloudflareBindings;

            const response = await generation.app.fetch(
                new Request("https://gen.pollinations.ai/generate"),
                bindings,
                executionContext(),
            );
            expect(startAndWait).toHaveBeenCalledTimes(1);
            expect(response.status).toBe(status);
            expect(response.headers.get("content-type")).toContain(
                "application/json",
            );
            expect(response.headers.get("retry-after")).toBe("30");
            expect(response.headers.get("x-cache-type")).toBeNull();
            expect(await response.json()).toEqual(payload);
        },
    );

    it("keeps Retry-After on a replayed balance refusal", async () => {
        const generation = createApp(createAdapter(new Map()));
        generation.app.onError(handleError);
        const payload = {
            error: {
                code: "INSUFFICIENT_BALANCE",
                message: "Your balance is empty",
                fixUrl: "https://enter.pollinations.ai",
            },
        };
        const startAndWait = vi.fn(async (_job: GenerationJob) => ({
            status: "failed",
            error: {
                httpStatus: 402,
                headers: [
                    ["content-type", "application/json"],
                    ["retry-after", "60"],
                ],
                body: new TextEncoder().encode(JSON.stringify(payload)),
            },
        }));
        const bindings = {
            GENERATION_COORDINATOR: { getByName: () => ({ startAndWait }) },
        } as unknown as CloudflareBindings;

        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            bindings,
            executionContext(),
        );
        expect(response.status).toBe(402);
        expect(response.headers.get("retry-after")).toBe("60");
    });

    it("keeps connected callers waiting past 90 seconds", async () => {
        vi.useFakeTimers();
        let coordinatorName = "";
        const cache = new Map<string, string>();
        let finish!: (result: { status: "cached" }) => void;
        const generation = createApp(createAdapter(cache));
        const bindings = {
            GENERATION_COORDINATOR: {
                getByName: (name: string) => {
                    coordinatorName = name;
                    return {
                        startAndWait: () =>
                            new Promise((resolve) => {
                                finish = resolve;
                            }),
                    };
                },
            },
        } as unknown as CloudflareBindings;

        let settled = false;
        const responsePromise = Promise.resolve(
            generation.app.fetch(
                new Request("https://gen.pollinations.ai/generate"),
                bindings,
                executionContext(),
            ),
        );
        void responsePromise.then(() => {
            settled = true;
        });
        await vi.waitFor(() => {
            expect(finish).toBeTypeOf("function");
        });
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(settled).toBe(false);

        cache.set("same-request", "generated-after-three-minutes");
        finish({ status: "cached" });
        const response = await responsePromise;

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("generated-after-three-minutes");
        expect(coordinatorName).toMatch(/^[0-9a-f]{64}$/);
    });

    it("returns 503 when coordination fails without starting a direct generation", async () => {
        const generation = createApp(createAdapter(new Map()));
        const bindings = {
            GENERATION_COORDINATOR: {
                getByName: () => ({
                    startAndWait: async () => {
                        throw new Error("rpc reset");
                    },
                    join: async () => null,
                }),
            },
        } as unknown as CloudflareBindings;

        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            bindings,
            executionContext(),
        );

        expect(response.status).toBe(503);
        expect(await response.text()).toBe(
            "Generation coordination is unavailable",
        );
        expect(generation.originHits).toBe(0);
    });

    it.each(["rpc", "completed-cache", "initial-cache", "rpc-and-cache"])(
        "classifies the %s failure in Tinybird without restarting generation",
        async (failure) => {
            const rpcError = Object.assign(new Error("RPC connection reset"), {
                durableObjectReset: true,
                overloaded: false,
                retryable: true,
            });
            const cacheError = new Error("R2 read failed");
            const adapter = createAdapter(new Map());
            const get = vi
                .spyOn(adapter, "get")
                .mockImplementation(async () => {
                    // A failed completed read is retried; this one stays down.
                    if (
                        failure === "initial-cache" ||
                        (get.mock.calls.length >= 2 && failure !== "rpc")
                    ) {
                        throw cacheError;
                    }
                    return null;
                });
            const startAndWait = vi.fn(async () => {
                if (failure.startsWith("rpc")) throw rpcError;
                return { status: "cached" };
            });
            const requests: Request[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    requests.push(new Request(input, init));
                    return new Response("ok");
                },
            );
            const generation = createApp(adapter);
            generation.app.onError(handleError);
            const ctx = createExecutionContext();
            const response = await generation.app.fetch(
                new Request("https://gen.pollinations.ai/generate"),
                {
                    ENVIRONMENT: "test",
                    TINYBIRD_INGEST_URL:
                        "https://tinybird.test/v0/events?name=generation_event_v2",
                    TINYBIRD_INGEST_TOKEN: "test_tinybird_token",
                    GENERATION_COORDINATOR: {
                        getByName: () => ({
                            startAndWait,
                            join: async () => null,
                        }),
                    },
                } as unknown as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(503);
            const body = await response.text();
            expect(body).toContain(
                failure.startsWith("rpc")
                    ? "Generation coordination is unavailable"
                    : "Generation cache is temporarily unavailable",
            );
            expect(body).not.toContain("RPC connection reset");
            expect(body).not.toContain("R2 read failed");
            expect(requests).toHaveLength(1);
            expect(new URL(requests[0].url).searchParams.get("name")).toBe(
                "error_event",
            );
            const event = await requests[0].json();
            expect(event).toMatchObject({
                message: failure.startsWith("rpc")
                    ? "Generation coordination is unavailable"
                    : "Generation cache is temporarily unavailable",
            });
            expect(event).not.toHaveProperty("stack");
            expect(JSON.stringify(event)).not.toContain(rpcError.message);
            expect(JSON.stringify(event)).not.toContain(cacheError.message);
            expect(startAndWait).toHaveBeenCalledTimes(
                failure === "initial-cache" ? 0 : 1,
            );
            expect(get).toHaveBeenCalledTimes(
                failure === "initial-cache"
                    ? 1 + CACHE_READ_RETRY_DELAYS_MS.length
                    : failure === "rpc"
                      ? 2
                      : 2 + CACHE_READ_RETRY_DELAYS_MS.length,
            );
            expect(generation.originHits).toBe(0);
        },
    );

    it.each([
        [
            "get: We encountered an internal error. Please try again. (10001)",
            "get: R2 error (10001)",
            "other",
        ],
        [
            "get: operation timed out (10001)",
            "get: R2 error (10001)",
            "timeout",
        ],
        [
            "head: Too many requests (10058)",
            "head: R2 error (10058)",
            "rate_limited",
        ],
        ["R2 read failed", "other", "other"],
    ])(
        "logs the cache failure %j as a fixed category without changing Infra Watch labels",
        (message, cause, infraWatchLabel) => {
            expect(cacheFailureFields(new Error(message))).toEqual({
                cause,
                errorName: "Error",
            });
            expect(errorCategory(new Error(message))).toBe(infraWatchLabel);
        },
    );

    it("never logs an unknown error name or a non-Error value", () => {
        const custom = Object.assign(new Error("x"), {
            name: "prompt text sk-secret",
        });
        expect(cacheFailureFields(custom).errorName).toBe("other");
        expect(cacheFailureFields("sk-secret")).toEqual({
            cause: "non_error",
            errorName: "non_error",
        });
    });

    it.each([
        ["the initial lookup", 1],
        ["a finished generation", 2],
    ])(
        "retries a failed read of %s instead of failing with 503",
        async (_, failingCall) => {
            const cache = new Map<string, string>();
            const adapter = createAdapter(cache);
            const read = adapter.get.bind(adapter);
            const get = vi
                .spyOn(adapter, "get")
                .mockImplementation(async (c, key) => {
                    // One read fails once: the lookup, or the read after the run.
                    if (get.mock.calls.length === failingCall) {
                        throw new Error(
                            "get: We encountered an internal error. Please try again. (10001)",
                        );
                    }
                    return read(c, key);
                });
            const startAndWait = vi.fn(async () => {
                cache.set("same-request", "generated-once");
                return { status: "generated" };
            });
            const generation = createApp(adapter);
            const response = await generation.app.fetch(
                new Request("https://gen.pollinations.ai/generate"),
                {
                    GENERATION_COORDINATOR: {
                        getByName: () => ({
                            startAndWait,
                            join: async () => null,
                        }),
                    },
                } as unknown as CloudflareBindings,
                executionContext(),
            );
            expect(response.status).toBe(200);
            expect(await response.text()).toBe("generated-once");
            expect(response.headers.get("X-Cache")).toBe("MISS");
            expect(startAndWait).toHaveBeenCalledTimes(1);
            expect(get).toHaveBeenCalledTimes(3);
            expect(generation.originHits).toBe(0);
        },
    );

    it("reads a saved result once after an RPC failure without restarting generation", async () => {
        const cache = new Map<string, string>();
        const adapter = createAdapter(cache);
        const get = vi.spyOn(adapter, "get");
        const capture = vi.spyOn(adapter, "capture");
        const startAndWait = vi.fn(async () => {
            cache.set("same-request", "generated-once");
            throw new Error("rpc reset after completion");
        });
        const generation = createApp(adapter);
        const response = await generation.app.fetch(
            new Request("https://gen.pollinations.ai/generate"),
            {
                GENERATION_COORDINATOR: {
                    getByName: () => ({ startAndWait, join: async () => null }),
                },
            } as unknown as CloudflareBindings,
            executionContext(),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("generated-once");
        expect(response.headers.get("X-Cache")).toBe("HIT");
        expect(startAndWait).toHaveBeenCalledTimes(1);
        expect(get).toHaveBeenCalledTimes(2);
        expect(capture).not.toHaveBeenCalled();
        expect(generation.originHits).toBe(0);
    });

    it.each([false, true])(
        "rejoins a run that outlives its RPC once on a new stub, unless overloaded=%s",
        async (overloaded) => {
            const startAndWait = vi.fn(async () => {
                throw Object.assign(new Error("rpc failed mid-run"), {
                    overloaded,
                });
            });
            // Cloudflare: a stub that threw keeps failing.
            const brokenJoin = vi.fn(async () => {
                throw new Error("stub is broken");
            });
            const join = vi.fn(async () => ({
                status: "uncached",
                body: "billed private result",
                headers: [["content-type", "text/plain"]],
            }));
            const getByName = vi
                .fn()
                .mockReturnValueOnce({ startAndWait, join: brokenJoin })
                .mockReturnValueOnce({ join });
            const generation = createApp(createAdapter(new Map()));
            const response = await generation.app.fetch(
                new Request("https://gen.pollinations.ai/generate"),
                {
                    GENERATION_COORDINATOR: { getByName },
                } as unknown as CloudflareBindings,
                executionContext(),
            );
            expect(response.status).toBe(overloaded ? 503 : 200);
            if (!overloaded) {
                expect(await response.text()).toBe("billed private result");
                expect(getByName.mock.calls[1]).toEqual(
                    getByName.mock.calls[0],
                );
            }
            expect(startAndWait).toHaveBeenCalledTimes(1);
            expect(brokenJoin).not.toHaveBeenCalled();
            expect(join).toHaveBeenCalledTimes(overloaded ? 0 : 1);
            expect(generation.originHits).toBe(0);
        },
    );

    it("checks the key's model access before serving a cached result", async () => {
        const cache = new Map([["same-request", "cached-output"]]);
        const app = new Hono<TestEnv>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("auth", {
                    requireUser: () => ({ id: "user-1" }) as never,
                    requireModelAccess: () => {
                        throw new HTTPException(403, {
                            message: "model not allowed",
                        });
                    },
                });
                await next();
            })
            .all(
                "/generate",
                createGenerationCache(createAdapter(cache)),
                () => new Response("origin"),
            );
        const response = await app.request("/generate", {}, {});
        expect(response.status).toBe(403);
    });
});
