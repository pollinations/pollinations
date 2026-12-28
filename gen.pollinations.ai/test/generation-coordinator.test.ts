import {
    createExecutionContext,
    listDurableObjectIds,
    runInDurableObject,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getUserBalance } from "@shared/billing/balance.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
    GenerationJob,
    GenerationOutcome,
} from "@/middleware/generation-deduplication.ts";
import { MediaUpload } from "../../media.pollinations.ai/src/media-upload.ts";
import worker from "../src/index.ts";
import googleCloudAuth from "../src/text/auth/googleCloudAuth.ts";
import { newJobCoordinatorIds } from "./helpers/generation-coordinators.ts";
import { prunaSource } from "./image/fixtures/pruna-source-videos.ts";

function testJob(key: string, method = "GET"): GenerationJob {
    return {
        cache: { storage: "text", key },
        request: {
            url: "https://gen.pollinations.ai/robots.txt",
            method,
            headers: [],
        },
        auth: {
            user: { id: "user-1", tier: "seed" },
            apiKey: { id: "key-1" },
        },
        requestId: "request-1",
        balanceCheckResult: {
            selectedMeterId: "local:tier",
            selectedMeterSlug: "v1:meter:tier",
            balances: { "v1:meter:tier": 1, "v1:meter:pack": 2 },
        },
    };
}

async function waitForAlarm(state: DurableObjectState): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await state.storage.getAlarm()) !== null) return;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error("Generation alarm was not scheduled");
}

/** Runs one job through a fresh coordinator's alarm and leaves no state. */
async function runAlarmJob(): Promise<GenerationOutcome> {
    const stub = env.GENERATION_COORDINATOR.getByName(
        `test-${crypto.randomUUID()}`,
    );
    return runInDurableObject(stub, async (coordinator, state) => {
        const result = coordinator.startAndWait(
            testJob(`handoff-${crypto.randomUUID()}`),
        );
        await waitForAlarm(state);
        await coordinator.alarm();
        await state.storage.deleteAlarm();
        expect([...(await state.storage.list()).keys()]).toEqual([]);
        return result;
    });
}

afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
});

describe("GenerationCoordinator", () => {
    it.each([false, true])(
        "delivers an empty Gemini OCR answer to both joined callers (fallback=%s)",
        async (fallback) => {
            const model = "google/gemini-3.8-flash";
            const { key } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
                "test-token",
            );
            const tinybird = createMockTinybird();
            const providers: string[] = [];
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const req = new Request(input, init);
                    const url = new URL(req.url);
                    const host = new URL(
                        req.headers.get("x-portkey-custom-host") ?? req.url,
                    ).host;
                    if (host === "portkey.test" || host === "openrouter.ai") {
                        providers.push(host);
                        if (fallback && host === "portkey.test")
                            return Response.json(
                                { error: { message: "Unavailable" } },
                                { status: 503 },
                            );
                        await gate;
                        return Response.json({
                            model,
                            choices: [
                                {
                                    index: 0,
                                    message: {
                                        role: "assistant",
                                        content: null,
                                    },
                                    finish_reason: "stop",
                                },
                            ],
                            usage: {
                                prompt_tokens: 100,
                                completion_tokens: 20,
                                total_tokens: 120,
                            },
                        });
                    }
                    if (url.pathname === "/v0/pipes/public_model_stats.json")
                        return Response.json({ data: [] });
                    const handler = tinybird.handlerMap[url.host];
                    if (handler) return handler(req);
                    throw new Error(`Unexpected outbound host: ${host}`);
                },
            );
            const body = JSON.stringify({
                model,
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: `Transcribe visible words. Request ${crypto.randomUUID()}`,
                            },
                            {
                                type: "image_url",
                                image_url: {
                                    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                                },
                            },
                        ],
                    },
                ],
            });
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            const submit = () =>
                SELF.fetch("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body,
                });
            const expected = fallback
                ? ["portkey.test", "openrouter.ai"]
                : ["portkey.test"];
            const first = submit();
            let second: Promise<Response>;
            try {
                await vi.waitFor(() => expect(providers).toEqual(expected));
                const [id] = await newJobCoordinatorIds(existing);
                const stub = env.GENERATION_COORDINATOR.get(id);
                second = submit();
                await vi.waitFor(async () =>
                    expect(
                        await runInDurableObject(
                            stub,
                            (coordinator) =>
                                Reflect.get(coordinator, "waiters").size,
                        ),
                    ).toBe(2),
                );
            } finally {
                release();
            }
            for (const response of await Promise.all([first, second])) {
                expect(response.status).toBe(200);
                // An empty answer is cached like any other answer.
                expect(response.headers.get("cache-control")).not.toContain(
                    "no-store",
                );
                expect(await response.json()).toMatchObject({
                    choices: [
                        { message: { content: null }, finish_reason: "stop" },
                    ],
                });
            }
            expect(providers).toEqual(expected);
            await vi.waitFor(() =>
                expect(
                    tinybird.state.events.filter(
                        (event) => event.isBilledUsage,
                    ),
                ).toMatchObject([
                    {
                        modelUsed: fallback
                            ? `${model}:openrouter:vertex-global`
                            : model,
                        fallbackUsed: fallback,
                    },
                ]),
            );
        },
    );

    it.each([false, true])(
        "settles Nano Banana 2.1 once across disconnect, rejoin and R2 replay (fallback=%s)",
        async (fallback) => {
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            env.GOOGLE_PROJECT_ID = "test-project";
            vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
                "test-access-token",
            );
            const tinybird = createMockTinybird();
            const image =
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            const usage = {
                promptTokenCount: 10,
                candidatesTokenCount: 1680,
                totalTokenCount: 1690,
                promptTokensDetails: [{ modality: "TEXT", tokenCount: 10 }],
                candidatesTokensDetails: [
                    { modality: "IMAGE", tokenCount: 1680 },
                ],
            };
            let attempts = 0;
            let executions = 0;
            let release!: () => void;
            let started!: () => void;
            const waiting = new Promise<void>((resolve) => {
                release = resolve;
            });
            const providerStarted = new Promise<void>((resolve) => {
                started = resolve;
            });
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const request = new Request(input, init);
                    const url = new URL(request.url);
                    if (
                        url.host === "aiplatform.googleapis.com" ||
                        url.host === "ai-gateway.vercel.sh"
                    ) {
                        attempts++;
                        if (
                            fallback &&
                            url.host === "aiplatform.googleapis.com"
                        )
                            return Response.json(
                                { error: { message: "Quota exceeded" } },
                                { status: 429 },
                            );
                        executions++;
                        started();
                        await waiting;
                        return Response.json(
                            fallback
                                ? {
                                      choices: [
                                          {
                                              message: {
                                                  images: [
                                                      {
                                                          image_url: {
                                                              url: `data:image/png;base64,${image}`,
                                                          },
                                                      },
                                                  ],
                                                  provider_metadata: {
                                                      google: {
                                                          usageMetadata: usage,
                                                      },
                                                  },
                                              },
                                          },
                                      ],
                                      usage: {
                                          prompt_tokens: 10,
                                          completion_tokens: 1680,
                                          total_tokens: 1690,
                                          cost: 0.050415,
                                      },
                                  }
                                : {
                                      candidates: [
                                          {
                                              content: {
                                                  parts: [
                                                      {
                                                          inlineData: {
                                                              mimeType:
                                                                  "image/png",
                                                              data: image,
                                                          },
                                                      },
                                                  ],
                                              },
                                              finishReason: "STOP",
                                          },
                                      ],
                                      usageMetadata: usage,
                                  },
                        );
                    }
                    if (url.pathname === "/v0/pipes/public_model_stats.json")
                        return Response.json({ data: [] });
                    const handler = tinybird.handlerMap[url.host];
                    if (handler) return handler(request);
                    throw new Error(
                        `Unexpected outbound request: ${url.host}${url.pathname}`,
                    );
                },
            );
            const request = () =>
                new Request(
                    `https://gen.pollinations.ai/image/coordinator-${cryptoId}?model=google/gemini-nano-banana-2.1&seed=42&width=1920&height=1080`,
                    { headers: { authorization: `Bearer ${key}` } },
                );
            const cryptoId = crypto.randomUUID();
            const before = await getUserBalance(drizzle(env.DB), userId);
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            const abort = new AbortController();
            const first = SELF.fetch(
                new Request(request(), { signal: abort.signal }),
            );
            await Promise.race([
                providerStarted,
                first.then(async (response) => {
                    if (!executions)
                        throw new Error(
                            `Provider not started: ${response.status} ${await response.text()}`,
                        );
                }),
            ]);
            const ids = await newJobCoordinatorIds(existing);
            expect(ids).toHaveLength(1);
            const stub = env.GENERATION_COORDINATOR.get(ids[0]);
            const stored = await runInDurableObject(
                stub,
                (_coordinator, state) =>
                    state.storage.get<GenerationJob>("job"),
            );
            if (!stored) throw new Error("Generation job was not persisted");
            let disconnected: Error | undefined;
            const settled = first.catch((error: Error) => {
                disconnected = error;
            });
            abort.abort();
            await vi.waitFor(() =>
                expect(disconnected?.name).toBe("AbortError"),
            );
            const ctx = createExecutionContext();
            const joined = worker.fetch(request(), env, ctx);
            try {
                await vi.waitFor(async () =>
                    expect(
                        await runInDurableObject(
                            stub,
                            (coordinator) =>
                                Reflect.get(coordinator, "waiters").size,
                        ),
                    ).toBe(2),
                );
            } finally {
                release();
            }
            const response = await joined;
            expect(response.status).toBe(200);
            const output = await response.arrayBuffer();
            expect(Buffer.from(output)).toEqual(Buffer.from(image, "base64"));
            await Promise.all([settled, waitOnExecutionContext(ctx)]);
            const cacheCtx = createExecutionContext();
            const cached = await worker.fetch(request(), env, cacheCtx);
            expect(cached.headers.get("x-cache")).toBe("HIT");
            expect(await cached.arrayBuffer()).toEqual(output);
            await waitOnExecutionContext(cacheCtx);
            expect(executions).toBe(1);
            expect(attempts).toBe(fallback ? 2 : 1);
            const billed = tinybird.state.events.filter(
                (event) => event.isBilledUsage,
            );
            expect(billed).toHaveLength(1);
            expect(billed[0].modelProviderUsed).toBe(
                fallback ? "vercel" : "google",
            );
            const after = await getUserBalance(drizzle(env.DB), userId);
            expect(before.packBalance - after.packBalance).toBeCloseTo(
                billed[0].totalPrice,
                8,
            );
            expect(after.tierBalance).toBe(before.tierBalance);
            const file = await env.MEDIA.get(stored.cache.key);
            expect(file?.status).toBe(200);
            expect(await file?.arrayBuffer()).toEqual(output);
        },
    );

    it.each([
        ["url", "in the alarm"],
        ["b64_json", "in the alarm"],
        ["url", "behind the public origin"],
        ["url", "with exhausted handoff writes"],
    ] as const)(
        "executes Seedream uploads once through the real coordinator (%s, %s)",
        async (responseFormat, execution) => {
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            env.REPLICATE_API_TOKEN = "not-a-secret-workers-test-only";
            const handoffs: ExecutionContext[] = [];
            const retryLog = vi.spyOn(console, "warn");
            let handoffWriteAttempts = 0;
            const handoffFails = execution === "with exhausted handoff writes";
            if (execution !== "in the alarm") {
                env.GENERATION_EXECUTION_ORIGIN = "https://gen.pollinations.ai";
                onTestFinished(() => {
                    env.GENERATION_EXECUTION_ORIGIN = undefined;
                });
            }
            const tinybird = createMockTinybird();
            let executions = 0;
            let requestBytes = 0;
            let release!: () => void;
            const providerWaiting = new Promise<void>((resolve) => {
                release = resolve;
            });
            let started!: () => void;
            const providerStarted = new Promise<void>((resolve) => {
                started = resolve;
            });
            const output = new Uint8Array(handoffFails ? 100 : 6 * 1024 * 1024);
            output.set(
                Buffer.from(
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lPFCAAAAAABJRU5ErkJggg==",
                    "base64",
                ),
            );
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const url = new URL(
                        input instanceof Request ? input.url : String(input),
                    );
                    if (url.host === "api.replicate.com") {
                        expect(url.pathname).toBe(
                            "/v1/models/bytedance/seedream-4/predictions",
                        );
                        expect(init?.method).toBe("POST");
                        executions++;
                        requestBytes = String(init?.body ?? "").length;
                        started();
                        await providerWaiting;
                        return Response.json(
                            {
                                id: "large-seedream-test",
                                status: "succeeded",
                                output: [
                                    "https://replicate.delivery/large-seedream.png",
                                ],
                            },
                            { status: 201 },
                        );
                    }
                    if (url.host === "replicate.delivery") {
                        return new Response(output, {
                            headers: { "content-type": "image/png" },
                        });
                    }
                    // The uploaded images, read back from media.
                    if (url.host === "media.pollinations.ai") {
                        return (
                            (await env.MEDIA.get(url.pathname.slice(1))) ??
                            new Response(null, { status: 404 })
                        );
                    }
                    if (
                        url.host === "gen.pollinations.ai" &&
                        url.pathname.startsWith("/internal/generation/")
                    ) {
                        const context = createExecutionContext();
                        handoffs.push(context);
                        const bucket = env.TEST_MEDIA_BUCKET;
                        const put = vi.spyOn(bucket, "put");
                        const error = new Error(
                            "put: Service unavailable (10043)",
                        );
                        if (handoffFails) put.mockRejectedValue(error);
                        else put.mockRejectedValueOnce(error);
                        const media = new MediaUpload(context, {
                            MEDIA_BUCKET: bucket,
                            DB: env.DB,
                            MAX_FILE_SIZE: "104857600",
                        });
                        const handoff = await worker.fetch(
                            new Request(input, init),
                            {
                                ...env,
                                MEDIA: media as unknown as typeof env.MEDIA,
                            },
                            context,
                        );
                        handoffWriteAttempts = put.mock.calls.length;
                        const [initial, retry] = put.mock.calls;
                        expect(retry[0]).toBe(initial[0]);
                        expect(
                            retry[1] === initial[1],
                            "retry reuses the upload body",
                        ).toBe(true);
                        expect(retry[2]).toEqual(initial[2]);
                        return handoff;
                    }
                    if (url.pathname === "/v0/pipes/public_model_stats.json") {
                        return Response.json({ data: [] });
                    }
                    const handler = tinybird.handlerMap[url.host];
                    if (handler) return handler(new Request(input, init));
                    throw new Error(
                        `Unexpected outbound request: ${url.host}${url.pathname}`,
                    );
                },
            );
            const prompt = `large reference coordinator test ${crypto.randomUUID()}`;
            // The two-file 22 MB case from #14684.
            const request = (apiKey = key) => {
                const form = new FormData();
                form.set("model", "bytedance/seedream-4.0");
                form.set("prompt", prompt);
                form.set("safe", "false");
                form.set("size", "1920x1080");
                form.set("response_format", responseFormat);
                for (const size of handoffFails
                    ? [100]
                    : [9_992_143, 12_285_506]) {
                    const bytes = new Uint8Array(size);
                    bytes.set(output.subarray(0, 8));
                    form.append(
                        "image",
                        new Blob([bytes], { type: "image/png" }),
                        "input.png",
                    );
                }
                return new Request(
                    "https://gen.pollinations.ai/v1/images/edits",
                    {
                        method: "POST",
                        headers: { authorization: `Bearer ${apiKey}` },
                        body: form,
                    },
                );
            };
            const before = await getUserBalance(drizzle(env.DB), userId);
            const existingIds = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            const abort = new AbortController();
            const first = SELF.fetch(
                new Request(request(), { signal: abort.signal }),
            );
            await Promise.race([
                providerStarted,
                first.then(async (response) => {
                    if (executions === 0)
                        throw new Error(
                            `Owner returned before provider: ${response.status} ${await response.text()}`,
                        );
                }),
            ]);
            const ids = await newJobCoordinatorIds(existingIds);
            expect(ids).toHaveLength(1);
            const stub = env.GENERATION_COORDINATOR.get(ids[0]);
            const stored = await runInDurableObject(
                stub,
                async (_coordinator, state) =>
                    state.storage.get<{
                        bodyChunks: number;
                        started: boolean;
                        requestId: string;
                        cache: GenerationJob["cache"];
                    }>("job"),
            );
            if (!stored) throw new Error("Generation job was not persisted");
            expect(stored.started).toBe(true);
            // The replay carries the stored images' URLs, not their bytes.
            expect(stored.bodyChunks).toBe(1);
            let disconnectError: Error | undefined;
            const firstSettled = first.catch((error: Error) => {
                disconnectError = error;
            });
            abort.abort();
            await vi.waitFor(
                () => expect(disconnectError?.name).toBe("AbortError"),
                { timeout: 3000 },
            );
            const secondContext = createExecutionContext();
            const second = worker.fetch(request(), env, secondContext);
            try {
                await vi.waitFor(
                    async () =>
                        expect(
                            await runInDurableObject(
                                stub,
                                (coordinator) =>
                                    Reflect.get(coordinator, "waiters").size,
                            ),
                        ).toBe(2),
                    { timeout: 5000 },
                );
            } finally {
                release();
            }
            const response = await second;
            await Promise.all([
                firstSettled,
                waitOnExecutionContext(secondContext),
                ...handoffs.map(waitOnExecutionContext),
            ]);
            const billed = tinybird.state.events.filter(
                (event) => event.isBilledUsage,
            );
            // An output that never reached storage is not charged.
            expect(billed.map((event) => event.requestId)).toEqual(
                handoffFails ? [] : [stored.requestId],
            );
            if (handoffFails) {
                expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(
                    before,
                );
                expect(executions).toBe(1);
                expect(handoffWriteAttempts).toBe(3);
                expect(response.ok).toBe(false);
                await response.text();
                expect(tinybird.state.errorEvents).toContainEqual(
                    expect.objectContaining({
                        request_id: stored.requestId,
                        // Storage now fails inside the tracked request.
                        route_path: "/v1/images/edits",
                        message: "put: R2 error (10043)",
                        status: 500,
                    }),
                );
                return;
            }
            expect(
                response.status,
                response.status === 200 ? "" : await response.text(),
            ).toBe(200);
            expect(response.headers.get("x-cache")).toBe("MISS");
            const result = (
                await response.json<{
                    data: { url?: string; b64_json?: string }[];
                }>()
            ).data[0];
            if (responseFormat === "url")
                expect(result.url).toContain("media.pollinations.ai/");
            else
                expect(result.b64_json?.length).toBe(
                    Math.ceil(output.length / 3) * 4,
                );
            expect(handoffs).toHaveLength(
                execution === "behind the public origin" ? 1 : 0,
            );
            // Another account uploading the same images gets the cached file.
            const other = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const cacheContext = createExecutionContext();
            const cached = await worker.fetch(
                request(other.key),
                env,
                cacheContext,
            );
            expect(cached.status).toBe(200);
            expect(cached.headers.get("x-cache")).toBe("HIT");
            await cached.text();
            await waitOnExecutionContext(cacheContext);
            expect(
                tinybird.state.events.filter((event) => event.isBilledUsage),
            ).toEqual(billed);
            expect(executions).toBe(1);
            // Replicate's Seedream still receives both images inline.
            expect(requestBytes).toBeGreaterThan(29_700_000);
            if (execution === "behind the public origin") {
                expect(handoffWriteAttempts).toBe(2);
                expect(retryLog).toHaveBeenCalledWith(
                    "Retrying R2 generation write",
                    {
                        requestId: stored.requestId,
                        binding: "MEDIA_BUCKET",
                        attempt: 1,
                        code: "10043",
                    },
                );
            }
            expect(billed[0].totalPrice).toBeGreaterThan(0);
            const after = await getUserBalance(drizzle(env.DB), userId);
            expect(before.packBalance - after.packBalance).toBeCloseTo(
                billed[0].totalPrice,
                8,
            );
            expect(after.tierBalance).toBe(before.tierBalance);
            const file = await env.MEDIA.get(stored.cache.key);
            expect(file?.status).toBe(200);
            if (!file) throw new Error("Generated file was not cached");
            const bytes = await file.arrayBuffer();
            expect(bytes.byteLength).toBe(output.length);
            expect(await crypto.subtle.digest("SHA-256", bytes)).toEqual(
                await crypto.subtle.digest("SHA-256", output),
            );
            const remaining = await runInDurableObject(
                stub,
                async (_coordinator, state) => [
                    ...(await state.storage.list()).keys(),
                ],
            );
            expect(remaining).toEqual([]);
        },
        60_000,
    );
    // Four concurrent 10 MiB edits crashed staging (#21974): each copy of the
    // upload sat in the shared isolate several times over.
    it("runs four concurrent 10 MiB multipart edits", async () => {
        const { key } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        env.REPLICATE_API_TOKEN = "not-a-secret-workers-test-only";
        const tinybird = createMockTinybird();
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lPFCAAAAAABJRU5ErkJggg==",
            "base64",
        );
        let executions = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const url = new URL(
                    input instanceof Request ? input.url : String(input),
                );
                if (url.host === "api.replicate.com") {
                    executions++;
                    return Response.json(
                        {
                            id: `concurrent-${executions}`,
                            status: "succeeded",
                            output: ["https://replicate.delivery/out.png"],
                        },
                        { status: 201 },
                    );
                }
                if (url.host === "replicate.delivery")
                    return new Response(png, {
                        headers: { "content-type": "image/png" },
                    });
                if (url.host === "media.pollinations.ai")
                    return (
                        (await env.MEDIA.get(url.pathname.slice(1))) ??
                        new Response(null, { status: 404 })
                    );
                if (url.pathname === "/v0/pipes/public_model_stats.json")
                    return Response.json({ data: [] });
                const handler = tinybird.handlerMap[url.host];
                if (handler) return handler(new Request(input, init));
                throw new Error(
                    `Unexpected outbound request: ${url.host}${url.pathname}`,
                );
            },
        );
        const responses = await Promise.all(
            [1, 2, 3, 4].map((seed) => {
                const bytes = new Uint8Array(10 * 1024 * 1024);
                bytes.set(png);
                bytes[bytes.length - 1] = seed;
                const form = new FormData();
                form.set("model", "bytedance/seedream-4.0");
                form.set("prompt", `concurrent edit ${crypto.randomUUID()}`);
                form.set("size", "1024x1024");
                form.append(
                    "image",
                    new Blob([bytes], { type: "image/png" }),
                    "input.png",
                );
                return SELF.fetch(
                    "https://gen.pollinations.ai/v1/images/edits",
                    {
                        method: "POST",
                        headers: { authorization: `Bearer ${key}` },
                        body: form,
                    },
                );
            }),
        );
        for (const response of responses) {
            expect(
                response.status,
                response.status === 200 ? "" : await response.text(),
            ).toBe(200);
            await response.arrayBuffer();
        }
        expect(executions).toBe(4);
    }, 60_000);
    it("isolates a 38 MiB upload once for concurrent identical requests", async () => {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        // Restored afterwards so live-provider tests elsewhere stay skipped.
        const liveKey = env.ELEVENLABS_API_KEY;
        onTestFinished(() => {
            env.ELEVENLABS_API_KEY = liveKey;
        });
        env.ELEVENLABS_API_KEY = "not-a-secret-workers-test-only";
        const tinybird = createMockTinybird();
        // Larger than the 38 MiB WAV that failed with a 503 in the issue.
        const seconds = 1250;
        const dataSize = 32_000 * seconds;
        const wav = new Uint8Array(44 + dataSize);
        const view = new DataView(wav.buffer);
        wav.set(new TextEncoder().encode("RIFF"), 0);
        view.setUint32(4, 36 + dataSize, true);
        wav.set(new TextEncoder().encode("WAVEfmt "), 8);
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, 16_000, true);
        view.setUint32(28, 32_000, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        wav.set(new TextEncoder().encode("data"), 36);
        view.setUint32(40, dataSize, true);
        for (let index = 44; index < wav.length; index += 4093) {
            wav[index] = index % 251;
        }
        expect(wav.byteLength).toBeGreaterThan(38 * 1024 * 1024);

        let executions = 0;
        let receivedDigest: ArrayBuffer | undefined;
        let release!: () => void;
        const providerWaiting = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const url = new URL(
                    input instanceof Request ? input.url : String(input),
                );
                if (url.host === "api.elevenlabs.io") {
                    expect(url.pathname).toBe("/v1/audio-isolation");
                    executions++;
                    const audio = (init?.body as FormData | undefined)?.get(
                        "audio",
                    );
                    if (!(audio instanceof File)) {
                        throw new Error("Provider request has no audio file");
                    }
                    receivedDigest = await crypto.subtle.digest(
                        "SHA-256",
                        await audio.arrayBuffer(),
                    );
                    await providerWaiting;
                    return new Response(new Uint8Array(2048), {
                        headers: {
                            "content-type": "audio/mpeg",
                            "character-cost": String(seconds * 12),
                        },
                    });
                }
                if (url.pathname === "/v0/pipes/public_model_stats.json") {
                    return Response.json({ data: [] });
                }
                const handler = tinybird.handlerMap[url.host];
                if (handler) return handler(new Request(input, init));
                throw new Error(
                    `Unexpected outbound request: ${url.host}${url.pathname}`,
                );
            },
        );
        const request = () => {
            const form = new FormData();
            form.set("model", "voice-isolator");
            form.set(
                "file",
                new File([wav], "large.wav", { type: "audio/wav" }),
            );
            return new Request(
                "https://gen.pollinations.ai/v1/audio/voice-isolator",
                {
                    method: "POST",
                    headers: { authorization: `Bearer ${key}` },
                    body: form,
                },
            );
        };
        const before = await getUserBalance(drizzle(env.DB), userId);
        const existingIds = await listDurableObjectIds(
            env.GENERATION_COORDINATOR,
        );
        const firstContext = createExecutionContext();
        const first = Promise.resolve(
            worker.fetch(request(), env, firstContext),
        );
        // The provider mock runs inside the coordinator. Awaiting a promise it
        // resolves would continue this test in the coordinator's I/O context,
        // where the first response can no longer be read, so poll instead.
        await vi.waitFor(() => expect(executions).toBe(1), { timeout: 30_000 });
        let stub: DurableObjectStub | undefined;
        for (const id of await newJobCoordinatorIds(existingIds)) {
            const candidate = env.GENERATION_COORDINATOR.get(id);
            const stored = await runInDurableObject(
                candidate,
                async (_coordinator, state) =>
                    state.storage.get<{ bodyChunks: number }>("job"),
            );
            if (stored) {
                // The 38 MiB body is persisted as 1 MB storage values.
                expect(stored.bodyChunks).toBe(Math.ceil(wav.length / 1e6));
                stub = candidate;
            }
        }
        if (!stub) throw new Error("Generation job was not persisted");
        const secondContext = createExecutionContext();
        const second = worker.fetch(request(), env, secondContext);
        try {
            await vi.waitFor(
                async () =>
                    expect(
                        await runInDurableObject(
                            stub,
                            (coordinator) =>
                                Reflect.get(coordinator, "waiters").size,
                        ),
                    ).toBe(2),
                { timeout: 10_000 },
            );
        } finally {
            release();
        }
        const responses = await Promise.all([first, second]);
        for (const response of responses) {
            const bytes = await response.arrayBuffer();
            expect(
                response.status,
                new TextDecoder().decode(bytes.slice(0, 500)),
            ).toBe(200);
            expect(response.headers.get("content-type")).toContain(
                "audio/mpeg",
            );
            expect(bytes.byteLength).toBe(2048);
        }
        await Promise.all([
            waitOnExecutionContext(firstContext),
            waitOnExecutionContext(secondContext),
        ]);

        expect(executions).toBe(1);
        expect(receivedDigest).toEqual(
            await crypto.subtle.digest("SHA-256", wav),
        );
        const billed = tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0].totalPrice).toBeGreaterThan(0);
        const after = await getUserBalance(drizzle(env.DB), userId);
        expect(before.packBalance - after.packBalance).toBeCloseTo(
            billed[0].totalPrice,
            8,
        );
        expect(
            await runInDurableObject(stub, async (_coordinator, state) => [
                ...(await state.storage.list()).keys(),
            ]),
        ).toEqual([]);
    }, 90_000);

    it("finds completed media through the real storage RPC service", async () => {
        const key = "d".repeat(64);
        await env.MEDIA.put(
            key,
            new Response("generated-image", {
                headers: { "Content-Type": "image/png" },
            }),
        );
        const job = testJob(key);
        job.cache.storage = "media";
        const stub = env.GENERATION_COORDINATOR.getByName(
            `media-${crypto.randomUUID()}`,
        );
        expect(
            await runInDurableObject(stub, (coordinator) =>
                coordinator.startAndWait(job),
            ),
        ).toEqual({ status: "cached" });
        const response = await env.MEDIA.get(key);
        expect(response?.headers.get("Link")).toBe(
            `<https://media.pollinations.ai/${key}>; rel="enclosure"`,
        );
        expect(await response?.text()).toBe("generated-image");
    });

    it("streams files above the RPC value-size limit through media storage", async () => {
        const key = "e".repeat(64);
        const size = 33 * 1024 * 1024;
        await env.MEDIA.put(
            key,
            new Response(new Uint8Array(size), {
                headers: { "Content-Type": "video/mp4" },
            }),
        );
        const response = await env.MEDIA.get(key);
        expect(response?.headers.get("x-content-size")).toBe(String(size));
        if (!response?.body) throw new Error("Stored video is missing");
        const reader = response.body.getReader();
        let received = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.length;
        }
        expect(received).toBe(size);
    });

    it("rejects a public handoff without the alarm's nonce", async () => {
        const ids = [
            env.GENERATION_COORDINATOR.idFromName(
                `test-${crypto.randomUUID()}`,
            ).toString(),
            "a".repeat(64),
        ];
        for (const id of ids) {
            const response = await SELF.fetch(
                `https://gen.pollinations.ai/internal/generation/${id}`,
                {
                    method: "POST",
                    headers: { "x-generation-handoff": crypto.randomUUID() },
                },
            );
            expect(response.status, id).toBe(404);
            await response.text();
        }
    });

    it("hands a failed job to the public origin with the alarm's outcome, once", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        const inAlarm = await runAlarmJob();
        env.GENERATION_EXECUTION_ORIGIN = "https://gen.pollinations.ai";
        onTestFinished(() => {
            env.GENERATION_EXECUTION_ORIGIN = undefined;
        });
        const replays: number[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const response = await worker.fetch(
                    new Request(input, init),
                    env,
                    createExecutionContext(),
                );
                // The nonce is single-use: a replay finds nothing to run.
                const replay = await worker.fetch(
                    new Request(input, init),
                    env,
                    createExecutionContext(),
                );
                replays.push(replay.status);
                await replay.text();
                return response;
            },
        );

        const handedOff = await runAlarmJob();

        expect(inAlarm.status).toBe("failed");
        expect(handedOff).toEqual(inAlarm);
        expect(replays).toEqual([404]);
    });

    it("fails waiters closed when the public origin refuses the handoff", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        env.GENERATION_EXECUTION_ORIGIN = "https://gen.pollinations.ai";
        onTestFinished(() => {
            env.GENERATION_EXECUTION_ORIGIN = undefined;
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response("blocked", { status: 403 }),
        );

        const result = await runAlarmJob();

        expect(result.status).toBe("failed");
        if (result.status !== "failed") return;
        expect(result.error.httpStatus).toBe(503);
        expect(new TextDecoder().decode(result.error.body)).toBe(
            "Detached generation failed",
        );
    });

    it("returns an existing cached generation without scheduling work", async () => {
        const key = `cached-${crypto.randomUUID()}`;
        await env.TEXT_BUCKET.put(key, "cached");
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );

        const result = await runInDurableObject(stub, (coordinator) =>
            coordinator.startAndWait(testJob(key)),
        );

        expect(result).toEqual({ status: "cached" });
    });

    it.each([
        ["startAndWait", "text"],
        ["submit", "text"],
        ["startAndWait", "media"],
        ["submit", "media"],
    ] as const)(
        "keeps RPC responsive during a stalled %s %s cache check and rechecks a stale miss",
        async (method, storage) => {
            const stub = env.GENERATION_COORDINATOR.getByName(
                `slow-cache-${crypto.randomUUID()}`,
            );
            const key = crypto.randomUUID().replaceAll("-", "").repeat(2);
            const job = { ...testJob(key), cache: { storage, key } };
            let lookupStarted = false;
            let release!: () => void;
            const blocked = new Promise<void>((resolve) => {
                release = resolve;
            });
            await runInDurableObject(stub, (coordinator) => {
                // Text caches use an R2 HEAD, media caches the storage RPC.
                // RPC stubs cannot be spied on, so swap the binding once.
                const coordinatorEnv = Reflect.get(coordinator, "env");
                const binding = storage === "text" ? "TEXT_BUCKET" : "MEDIA";
                const lookup = storage === "text" ? "head" : "has";
                const original = coordinatorEnv[binding];
                coordinatorEnv[binding] = {
                    [lookup]: async (key: string) => {
                        coordinatorEnv[binding] = original;
                        const result = await original[lookup](key);
                        lookupStarted = true;
                        await blocked;
                        return result;
                    },
                };
            });

            const pending = stub[method](job);
            let responsive = false;
            try {
                await vi.waitFor(() => expect(lookupStarted).toBe(true));
                responsive = await Promise.race([
                    stub.status("user-1").then(() => true),
                    new Promise<false>((resolve) =>
                        setTimeout(() => resolve(false), 1000),
                    ),
                ]);
                // An earlier execution can finish while this caller's cache
                // lookup is in flight. The alarm must recheck before executing.
                if (storage === "text") {
                    await env.TEXT_BUCKET.put(key, "completed-result");
                } else {
                    await env.MEDIA.put(
                        key,
                        new Response("completed-result", {
                            headers: { "content-type": "image/png" },
                        }),
                    );
                }
            } finally {
                release();
            }

            expect(await pending).toEqual(
                method === "submit" ? "pending" : { status: "cached" },
            );
            if (method === "submit") {
                await vi.waitFor(async () =>
                    expect(await stub.status("user-1")).toMatchObject({
                        status: "succeeded",
                    }),
                );
            }
            await runInDurableObject(stub, async (_coordinator, state) => {
                expect(await state.storage.get("job")).toBeUndefined();
                await state.storage.deleteAlarm();
            });
            const cached =
                storage === "text"
                    ? await env.TEXT_BUCKET.get(key)
                    : await env.MEDIA.get(key);
            expect(await cached?.text()).toBe("completed-result");
            expect(responsive).toBe(true);
        },
    );

    it("frees a coordinator's storage in a later alarm", async () => {
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const sizes = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                const deleteAll = vi.spyOn(state.storage, "deleteAll");
                const empty = state.storage.sql.databaseSize;
                const result = coordinator.startAndWait(
                    testJob(`missing-${crypto.randomUUID()}`),
                );
                await waitForAlarm(state);
                const queued = state.storage.sql.databaseSize;
                await coordinator.alarm();
                await result;
                // deleteAll() would hold the caller's response until it
                // reaches disk, so the response path only schedules it.
                const answered = {
                    deleteAllCalls: deleteAll.mock.calls.length,
                    reclaimAlarm: (await state.storage.getAlarm()) !== null,
                };
                await coordinator.alarm();
                return {
                    empty,
                    queued,
                    answered,
                    done: state.storage.sql.databaseSize,
                    alarm: await state.storage.getAlarm(),
                };
            },
        );
        expect(sizes.answered).toEqual({
            deleteAllCalls: 0,
            reclaimAlarm: true,
        });
        // Deleting every key keeps SQLite metadata; deleteAll() frees it.
        expect(sizes.queued).toBeGreaterThan(sizes.empty);
        expect(sizes.done).toBe(sizes.empty);
        expect(sizes.alarm).toBeNull();
    });

    it("keeps expiring an async record after a sync run replaced its alarm", async () => {
        const now = Date.now() + 60_000;
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const job = testJob(`missing-${crypto.randomUUID()}`);
        const alarm = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                // Started jobs fail closed without calling a provider.
                const failStarted = async () => {
                    while (!(await state.storage.get("job"))) {
                        await new Promise((resolve) => setTimeout(resolve, 0));
                    }
                    await state.storage.put("job", {
                        ...(await state.storage.get<object>("job")),
                        started: true,
                    });
                    await coordinator.alarm();
                };
                await coordinator.submit(job);
                await failStarted();
                clock.mockReturnValue(now + 1_000);
                const result = coordinator.startAndWait(job);
                await failStarted();
                await result;
                const expiresAt = await state.storage.getAlarm();
                await state.storage.deleteAlarm();
                return expiresAt;
            },
        );
        expect(alarm).toBe(now + 24 * 60 * 60 * 1_000);
    });

    it("lets a caller rejoin a running job without starting another", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const job = testJob(`missing-${crypto.randomUUID()}`);

        const [owner, joined, afterwards] = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                const owner = coordinator.startAndWait(job);
                await waitForAlarm(state);
                const joined = coordinator.join(job.cache);
                const { waiters } = coordinator as unknown as {
                    waiters: Set<unknown>;
                };
                while (waiters.size < 2) {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                }
                await coordinator.alarm();
                await state.storage.deleteAlarm();
                return Promise.all([
                    owner,
                    joined,
                    coordinator.join(job.cache),
                ]);
            },
        );
        expect(joined).toEqual(owner);
        expect(afterwards).toBeNull();
        await runInDurableObject(stub, async (_coordinator, state) => {
            expect(await state.storage.getAlarm()).toBeNull();
            expect(await state.storage.get("job")).toBeUndefined();
        });
    });

    it("joins concurrent callers for the same cache identity", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const job = testJob(`missing-${crypto.randomUUID()}`);

        const results = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                const owner = coordinator.startAndWait(job);
                const joiner = coordinator.startAndWait(job);
                await waitForAlarm(state);
                await coordinator.alarm();
                await state.storage.deleteAlarm();
                return Promise.all([owner, joiner]);
            },
        );
        expect(results.every((result) => result.status === "failed")).toBe(
            true,
        );
    });

    it.each([
        ["Replicate", false],
        ["Replicate", true],
        ["fal", false],
        ["fal with a unit price", false],
    ] as const)(
        "resumes an interrupted %s job once across disconnect, rejoin and R2 replay (origin=%s)",
        { timeout: 15_000 },
        async (provider, origin) => {
            const priced = provider === "fal with a unit price";
            const fal = provider === "fal" || priced;
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            env.REPLICATE_API_TOKEN = "workers-test-only";
            env.FAL_KEY = "workers-test-only";
            const falJob =
                "https://queue.fal.run/fal-ai/kling-video/requests/long";
            let priceLookups = 0;
            let interrupted = false;
            if (origin) {
                env.GENERATION_EXECUTION_ORIGIN = "https://gen.pollinations.ai";
                onTestFinished(() => {
                    env.GENERATION_EXECUTION_ORIGIN = undefined;
                });
            }
            const tinybird = createMockTinybird();
            const calls: string[] = [];
            const handoffs: ExecutionContext[] = [];
            const firstHandoff = Promise.withResolvers<Request>();
            const cutoff = Promise.withResolvers<Response>();
            const secondPoll = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            let polls = 0;
            const output = Uint8Array.of(0, 0, 0, 24);
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const req = new Request(input, init);
                    const url = new URL(req.url);
                    if (url.pathname.startsWith("/internal/generation/")) {
                        const ctx = createExecutionContext();
                        handoffs.push(ctx);
                        if (handoffs.length === 1) {
                            firstHandoff.resolve(req);
                            return cutoff.promise;
                        }
                        return worker.fetch(req, env, ctx);
                    }
                    if (url.host === "api.replicate.com") {
                        calls.push(`${req.method} ${url.pathname}`);
                        if (req.method === "POST") {
                            expect(req.headers.has("prefer")).toBe(false);
                            return Response.json(
                                { id: "long-edit", status: "processing" },
                                { status: 201 },
                            );
                        }
                        if (origin && ++polls === 1) {
                            secondPoll.resolve();
                            await release.promise;
                        }
                        return Response.json({
                            id: "long-edit",
                            status: "succeeded",
                            output: "https://replicate.delivery/edit.mp4",
                            metrics: {
                                billing: {
                                    resolution_target: "720p",
                                    video_output_duration_seconds: 64,
                                },
                            },
                        });
                    }
                    if (url.host === "api.fal.ai") {
                        // Down once the job resumes: a second lookup would
                        // drop the running job for the Replicate fallback.
                        if (++priceLookups > 1)
                            return new Response("down", { status: 503 });
                        return Response.json({
                            prices: [
                                {
                                    endpoint_id:
                                        url.searchParams.get("endpoint_id"),
                                    unit_price: 0.025,
                                    currency: "USD",
                                },
                            ],
                        });
                    }
                    if (url.host === "queue.fal.run") {
                        calls.push(`${req.method} ${url.pathname}`);
                        if (req.method === "POST")
                            return Response.json({
                                status_url: `${falJob}/status`,
                                response_url: falJob,
                            });
                        // The first object may poll before it is interrupted.
                        if (url.pathname.endsWith("/status"))
                            return Response.json({
                                status: interrupted
                                    ? "COMPLETED"
                                    : "IN_PROGRESS",
                            });
                        return Response.json(
                            {
                                duration: 3,
                                video: {
                                    url: "https://v3.fal.media/files/out.mp4",
                                },
                            },
                            { headers: { "x-fal-billable-units": "3" } },
                        );
                    }
                    if (
                        url.host === "replicate.delivery" ||
                        url.host === "v3.fal.media"
                    )
                        return new Response(output, {
                            headers: {
                                "content-type": "video/mp4",
                                "content-length": String(output.length),
                            },
                        });
                    if (url.pathname === "/v0/pipes/public_model_stats.json")
                        return Response.json({ data: [] });
                    const handler = tinybird.handlerMap[url.host];
                    if (handler) return handler(req);
                    throw new Error(`Unexpected host ${url.host}`);
                },
            );
            const url = `https://gen.pollinations.ai/video/${crypto.randomUUID()}?${
                fal
                    ? `model=${priced ? "alibaba/happywan&duration=3" : "kwaivgi/kling-v3.0-std"}`
                    : "model=bytedance/seedance-2.0-mini&duration=5"
            }&seed=42`;
            const request = (signal?: AbortSignal) =>
                new Request(url, {
                    signal,
                    headers: { authorization: `Bearer ${key}` },
                });
            const before = await getUserBalance(drizzle(env.DB), userId);
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            const controller = new AbortController();
            const owner = SELF.fetch(request(controller.signal));
            // Run the origin independently so its result can arrive after the cutoff.
            const late = origin
                ? worker.fetch(await firstHandoff.promise, env, handoffs[0])
                : undefined;
            await vi.waitFor(() => expect(calls).toHaveLength(1), {
                timeout: 3000,
            });
            const [id] = await newJobCoordinatorIds(existing);
            const stub = env.GENERATION_COORDINATOR.get(id);
            controller.abort();
            await expect(owner).rejects.toMatchObject({ name: "AbortError" });
            const joined = SELF.fetch(request());
            await vi.waitFor(async () =>
                expect(
                    await runInDurableObject(
                        stub,
                        (coordinator) =>
                            Reflect.get(coordinator, "waiters").size,
                    ),
                ).toBe(2),
            );
            const job = await runInDurableObject(stub, (_, state) =>
                state.storage.get<GenerationJob>("job"),
            );
            if (!job) throw new Error("Missing generation job");
            if (late) {
                cutoff.reject(new Error("Origin connection closed"));
                try {
                    await secondPoll.promise;
                    // The old origin finishes first, while the replacement owns the id.
                    expect(await (await late).json()).toMatchObject({
                        status: "failed",
                    });
                    await waitOnExecutionContext(handoffs[0]);
                    handoffs.shift();
                    expect(await env.MEDIA.has(job.cache.key)).toBe(false);
                    expect(
                        tinybird.state.events.filter((e) => e.isBilledUsage),
                    ).toHaveLength(0);
                } finally {
                    release.resolve();
                }
            } else {
                // Interrupt polling once the job is saved. The joined caller
                // reconnects to a fresh object.
                await vi.waitFor(async () =>
                    expect(
                        await runInDurableObject(
                            stub,
                            async (_, state) =>
                                (await state.storage.get<GenerationJob>("job"))
                                    ?.providerJob,
                        ),
                    ).toBeDefined(),
                );
                await expect(
                    runInDurableObject(stub, (_, state) =>
                        state.abort("test interruption"),
                    ),
                ).rejects.toThrow("test interruption");
                interrupted = true;
                const resumed = env.GENERATION_COORDINATOR.get(id);
                await vi.waitFor(async () =>
                    expect(
                        await runInDurableObject(
                            resumed,
                            (coordinator) =>
                                Reflect.get(coordinator, "waiters").size,
                        ),
                    ).toBeGreaterThan(0),
                );
                await runInDurableObject(resumed, (coordinator) =>
                    coordinator.alarm(),
                );
            }
            const response = await joined;
            expect(response.status).toBe(200);
            expect(await response.bytes()).toEqual(output);
            const replay = await SELF.fetch(request());
            expect(replay.headers.get("x-cache")).toBe("HIT");
            expect(await replay.bytes()).toEqual(output);
            expect(await (await env.MEDIA.get(job.cache.key))?.bytes()).toEqual(
                output,
            );
            await Promise.all(handoffs.map(waitOnExecutionContext));
            if (fal) {
                // One submission and one result read; status polls may repeat.
                expect(calls[0]).toBe(
                    priced
                        ? "POST /alibaba/happy-wan/text-to-video"
                        : "POST /fal-ai/kling-video/v3/standard/text-to-video",
                );
                expect(
                    calls.filter((call) => call.startsWith("POST")),
                ).toHaveLength(1);
                expect(calls.at(-1)).toBe(
                    "GET /fal-ai/kling-video/requests/long",
                );
                expect(
                    calls.filter((call) => !call.endsWith("/status")),
                ).toHaveLength(2);
            } else {
                expect(calls).toEqual([
                    "POST /v1/models/bytedance/seedance-2.0-mini/predictions",
                    "GET /v1/predictions/long-edit",
                    ...(origin ? ["GET /v1/predictions/long-edit"] : []),
                ]);
            }
            const billed = tinybird.state.events.filter(
                (event) => event.isBilledUsage,
            );
            expect(billed).toHaveLength(1);
            expect(billed[0].totalPrice).toBeGreaterThan(0);
            const after = await getUserBalance(drizzle(env.DB), userId);
            expect(before.packBalance - after.packBalance).toBeCloseTo(
                billed[0].totalPrice,
                8,
            );
        },
    );

    it.each([false, true])(
        "bills a finished lip sync job once after an interruption (file already stored=%s)",
        {
            timeout: 20_000,
        },
        async (alreadyStored) => {
            const { key, userId } = await createTestApiKey({
                user: { packBalance: 100 },
            });
            const original = env.ELEVENLABS_API_KEY;
            env.ELEVENLABS_API_KEY = "workers-test-only";
            onTestFinished(() => {
                env.ELEVENLABS_API_KEY = original;
            });
            const tinybird = createMockTinybird();
            const source = Uint8Array.from(atob(prunaSource), (char) =>
                char.charCodeAt(0),
            );
            const output = Uint8Array.of(0, 0, 0, 24);
            let submissions = 0;
            let downloads = 0;
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const req = new Request(input, init);
                    const url = new URL(req.url);
                    if (url.host === "api.elevenlabs.io") {
                        if (req.method === "POST") {
                            submissions++;
                            return Response.json({ lipsync_id: "job-1" });
                        }
                        return Response.json({
                            status: "completed",
                            duration_s: 5,
                            outputs: {
                                synced_video:
                                    "https://out.example.test/out.mp4",
                            },
                        });
                    }
                    if (url.host === "in.example.test")
                        return new Response(source, {
                            status: 206,
                            headers: {
                                "content-type": "video/mp4",
                                "content-range": `bytes 0-${source.length - 1}/${source.length}`,
                            },
                        });
                    if (url.host === "out.example.test") {
                        const headers = { "content-type": "video/mp4" };
                        if (++downloads > 1)
                            return new Response(output, { headers });
                        // The first transfer hangs after one chunk.
                        return new Response(
                            new ReadableStream<Uint8Array>({
                                start: (controller) =>
                                    controller.enqueue(output.subarray(0, 1)),
                            }),
                            { headers },
                        );
                    }
                    if (url.pathname === "/v0/pipes/public_model_stats.json")
                        return Response.json({ data: [] });
                    const handler = tinybird.handlerMap[url.host];
                    if (handler) return handler(req);
                    throw new Error(`Unexpected host ${url.host}`);
                },
            );
            const before = await getUserBalance(drizzle(env.DB), userId);
            const existing = await listDurableObjectIds(
                env.GENERATION_COORDINATOR,
            );
            const pending = SELF.fetch(
                `https://gen.pollinations.ai/video/${crypto.randomUUID()}?model=elevenlabs/eleven-lipsync-v1&reference_videos=https://in.example.test/in.mp4`,
                { headers: { authorization: `Bearer ${key}` } },
            );
            await vi.waitFor(() => expect(downloads).toBe(1), {
                timeout: 9000,
            });
            const [id] = await newJobCoordinatorIds(existing);
            const stub = env.GENERATION_COORDINATOR.get(id);
            const savedJob = () =>
                runInDurableObject(stub, (_, state) =>
                    state.storage.get<GenerationJob>("job"),
                );
            const job = await savedJob();
            if (!job) throw new Error("Missing generation job");
            expect(job.providerJob?.id).toBe("job-1");
            if (alreadyStored) {
                await env.MEDIA.put(
                    job.cache.key,
                    new Response(output, {
                        headers: { "content-type": "video/mp4" },
                    }),
                );
                // A caller that arrives before the job is billed must not end it.
                await runInDurableObject(stub, async (coordinator) => {
                    void coordinator.startAndWait(job);
                    await vi.waitFor(() =>
                        expect(Reflect.get(coordinator, "waiters").size).toBe(
                            2,
                        ),
                    );
                });
                expect((await savedJob())?.providerJob?.id).toBe("job-1");
            }
            await expect(
                runInDurableObject(stub, (_, state) =>
                    state.abort("test interruption"),
                ),
            ).rejects.toThrow("test interruption");
            const resumed = env.GENERATION_COORDINATOR.get(id);
            // A stored file reaches the caller at once; the alarm still bills it.
            if (!alreadyStored) {
                await vi.waitFor(async () =>
                    expect(
                        await runInDurableObject(
                            resumed,
                            (coordinator) =>
                                Reflect.get(coordinator, "waiters").size,
                        ),
                    ).toBeGreaterThan(0),
                );
            }
            await runInDurableObject(resumed, (coordinator) =>
                coordinator.alarm(),
            );

            const response = await pending;
            expect(response.status).toBe(200);
            expect(await response.bytes()).toEqual(output);
            expect(submissions).toBe(1);
            expect(downloads).toBe(2);
            const billed = tinybird.state.events.filter(
                (event) => event.isBilledUsage,
            );
            expect(billed).toHaveLength(1);
            const after = await getUserBalance(drizzle(env.DB), userId);
            expect(before.packBalance - after.packBalance).toBeCloseTo(
                0.275,
                8,
            );
        },
    );

    it("does not execute a generation again after an alarm interruption", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const key = `interrupted-${crypto.randomUUID()}`;

        const result = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                const pending = coordinator.startAndWait(testJob(key));
                await waitForAlarm(state);
                const job =
                    await state.storage.get<Record<string, unknown>>("job");
                await state.storage.put("job", { ...job, started: true });

                await coordinator.alarm();
                await state.storage.deleteAlarm();
                return pending;
            },
        );

        expect(result.status).toBe("failed");
        if (result.status !== "failed") return;
        expect(new TextDecoder().decode(result.error.body)).toBe(
            "Detached generation was interrupted",
        );
        expect(await env.TEXT_BUCKET.head(key)).toBeNull();
    });

    it.each(["text", "media"] as const)(
        "recovers an interrupted alarm from its completed %s cache entry",
        async (storage) => {
            const now = Date.now() + 60_000;
            vi.spyOn(Date, "now").mockReturnValue(now);
            const fetch = vi
                .spyOn(globalThis, "fetch")
                .mockRejectedValue(
                    new Error("Recovery must not call the provider"),
                );
            const stub = env.GENERATION_COORDINATOR.getByName(
                `recovery-${crypto.randomUUID()}`,
            );
            const key = crypto.randomUUID().replaceAll("-", "").repeat(2);
            const job = { ...testJob(key, "POST"), cache: { storage, key } };
            const recovered = await runInDurableObject(
                stub,
                async (coordinator, state) => {
                    const waiting = coordinator.startAndWait(
                        job,
                        new Response("request body").body ?? undefined,
                    );
                    await waitForAlarm(state);
                    await coordinator.submit(job);
                    // The executor saved its result, then the alarm died
                    // before finish() cleared the claimed job and record.
                    await state.storage.put("job", {
                        ...(await state.storage.get<object>("job")),
                        started: true,
                    });
                    if (storage === "text") {
                        await env.TEXT_BUCKET.put(key, "completed result");
                    } else {
                        await env.MEDIA.put(
                            key,
                            new Response("completed result", {
                                headers: { "content-type": "image/png" },
                            }),
                        );
                    }

                    await coordinator.alarm();
                    const outcome = await waiting;
                    const record = await coordinator.status("user-1");
                    const expiresAt = await state.storage.getAlarm();
                    expect([...(await state.storage.list()).keys()]).toEqual([
                        "async",
                    ]);
                    // A further alarm delivery must not execute anything.
                    await coordinator.alarm();
                    await state.storage.deleteAlarm();
                    return { outcome, record, expiresAt };
                },
            );

            expect(recovered.outcome).toEqual({ status: "cached" });
            expect(recovered.record).toMatchObject({
                status: "succeeded",
                ownerIds: ["user-1"],
                completedAt: now,
            });
            expect(recovered.record).not.toHaveProperty("error");
            expect(recovered.expiresAt).toBe(now + 24 * 60 * 60 * 1_000);
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("settles a pending async record when a sync join cancels its alarm", async () => {
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const cacheKey = crypto.randomUUID().replaceAll("-", "").repeat(2);
        const job = {
            ...testJob(cacheKey),
            cache: {
                storage: "media" as const,
                key: cacheKey,
            },
        };

        const result = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                // Arrange the state an eviction leaves behind: the alarm
                // claimed the job, the executor wrote the cache, and the
                // handler died before finish(). The scheduled alarm retry is
                // the only event that can still finalize the record.
                await state.storage.put("job", {
                    ...job,
                    bodyChunks: 0,
                    started: true,
                });
                await state.storage.put("async", {
                    ownerIds: ["async-owner"],
                    cache: { storage: "media", key: cacheKey },
                    status: "pending",
                    createdAt: Date.now(),
                });
                await state.storage.setAlarm(Date.now() + 60_000);
                await env.MEDIA.put(
                    cacheKey,
                    new Response("late-result", {
                        headers: { "content-type": "image/png" },
                    }),
                );

                // A sync client now submits the identical request and joins
                // on the freshly written cache.
                const outcome = await coordinator.startAndWait(job);
                return {
                    outcome,
                    record: await coordinator.status("async-owner"),
                    alarm: await state.storage.getAlarm(),
                };
            },
        );

        // The sync client is served from the cache...
        expect(result.outcome).toEqual({ status: "cached" });
        // ...but the pending async record must not be left without a wake-up.
        expect(result.alarm).not.toBeNull();
        // The sync caller (user-1) doesn't become an owner of the job.
        expect(result.record).toMatchObject({
            status: "succeeded",
            ownerIds: ["async-owner"],
        });
    });

    it.each(["startAndWait", "submit"] as const)(
        "%s wakes existing callers when a cache hit cancels the recovery alarm",
        async (method) => {
            const now = Date.now() + 60_000;
            vi.spyOn(Date, "now").mockReturnValue(now);
            const fetch = vi
                .spyOn(globalThis, "fetch")
                .mockRejectedValue(
                    new Error("Cache recovery must not call the provider"),
                );
            const stub = env.GENERATION_COORDINATOR.getByName(
                `cache-hit-waiters-${crypto.randomUUID()}`,
            );
            const key = crypto.randomUUID().replaceAll("-", "").repeat(2);
            const job = {
                ...testJob(key, "POST"),
                cache: { storage: "media" as const, key },
            };
            await runInDurableObject(stub, async (_coordinator, state) => {
                // A restarted coordinator still has a claimed job; its
                // public executor has not finished writing the cache yet.
                await state.storage.put({
                    job: { ...job, bodyChunks: 1, started: true },
                    "body:0": new TextEncoder().encode("request body"),
                    async: {
                        ownerIds: ["async-owner"],
                        cache: job.cache,
                        status: "pending",
                        createdAt: now,
                    },
                });
                await state.storage.setAlarm(now);
            });
            const waiting = Promise.all([
                stub.startAndWait(job),
                stub.startAndWait(job),
            ]);
            let outcomes: Awaited<typeof waiting> | null = null;
            try {
                await vi.waitFor(() =>
                    runInDurableObject(stub, (coordinator) => {
                        expect(Reflect.get(coordinator, "waiters").size).toBe(
                            2,
                        );
                    }),
                );
                await env.MEDIA.put(
                    key,
                    new Response("completed result", {
                        headers: { "content-type": "image/png" },
                    }),
                );
                expect(await stub[method](job)).toEqual(
                    method === "submit" ? "succeeded" : { status: "cached" },
                );
                outcomes = await Promise.race([
                    waiting,
                    new Promise<null>((resolve) =>
                        setTimeout(() => resolve(null), 1_000),
                    ),
                ]);
                await runInDurableObject(stub, async (coordinator, state) => {
                    expect(Reflect.get(coordinator, "waiters").size).toBe(0);
                    expect([...(await state.storage.list()).keys()]).toEqual([
                        "async",
                    ]);
                    expect(await state.storage.getAlarm()).toBe(
                        now + 24 * 60 * 60 * 1_000,
                    );
                    expect(
                        await coordinator.status("async-owner"),
                    ).toMatchObject({
                        status: "succeeded",
                        ownerIds:
                            method === "submit"
                                ? ["async-owner", "user-1"]
                                : ["async-owner"],
                    });
                    expect(
                        await coordinator.status("unrelated-user"),
                    ).toBeNull();
                });
            } finally {
                await runInDurableObject(stub, async (coordinator, state) => {
                    // Clean up pending RPCs on the unfixed implementation,
                    // so the regression fails an assertion, not a timeout.
                    if (Reflect.get(coordinator, "waiters").size) {
                        await Reflect.get(coordinator, "finish").call(
                            coordinator,
                            { status: "cached" },
                            0,
                        );
                    }
                    await state.storage.deleteAlarm();
                });
                await waiting;
            }
            expect(outcomes).toEqual([
                { status: "cached" },
                { status: "cached" },
            ]);
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("streams request bodies above the 32 MiB RPC limit into storage", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const job = testJob(`upload-${crypto.randomUUID()}`, "POST");
        const upload = new Uint8Array(40 * 1024 * 1024);
        for (let index = 0; index < upload.length; index += 4093) {
            upload[index] = index % 251;
        }
        // Real RPC through the stub, as the middleware calls it.
        const owner = stub.startAndWait(
            job,
            new Response(upload).body ?? undefined,
        );
        // A joiner's body is discarded; it shares the owner's stored copy.
        const joiner = stub.startAndWait(
            job,
            new Response(new Uint8Array(1024 * 1024)).body ?? undefined,
        );
        const persisted = await vi.waitFor(
            () =>
                runInDurableObject(stub, async (coordinator, state) => {
                    const waiters = Reflect.get(coordinator, "waiters").size;
                    if (waiters !== 2) throw new Error("Callers not joined");
                    const stored = await state.storage.get<{
                        bodyChunks: number;
                    }>("job");
                    if (!stored) throw new Error("Job not persisted");
                    const restored = await Reflect.get(
                        coordinator,
                        "restoreBody",
                    ).call(coordinator, stored.bodyChunks);
                    return {
                        bodyChunks: stored.bodyChunks,
                        digest: await crypto.subtle.digest(
                            "SHA-256",
                            await new Response(restored).arrayBuffer(),
                        ),
                    };
                }),
            { timeout: 20_000 },
        );
        expect(persisted.bodyChunks).toBe(Math.ceil(upload.length / 1e6));
        expect(persisted.digest).toEqual(
            await crypto.subtle.digest("SHA-256", upload),
        );

        await runInDurableObject(stub, async (coordinator, state) => {
            await coordinator.alarm();
            await state.storage.deleteAlarm();
        });
        const results = await Promise.all([owner, joiner]);
        expect(results.map((result) => result.status)).toEqual([
            "failed",
            "failed",
        ]);
        expect(
            await runInDurableObject(stub, async (_coordinator, state) => [
                ...(await state.storage.list()).keys(),
            ]),
        ).toEqual([]);
    }, 60_000);

    it("fails a missing stored chunk before execution, billing or cache writes", async () => {
        const { userId } = await createTestApiKey({ user: { packBalance: 1 } });
        const before = await getUserBalance(drizzle(env.DB), userId);
        const outbound = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("Unexpected fetch"));
        const job = testJob(crypto.randomUUID(), "POST");
        job.cache.storage = "media";
        job.auth.user.id = userId;
        job.request.url = "https://gen.pollinations.ai/v1/images/generations";
        job.request.headers = [["content-type", "application/json"]];
        const stub = env.GENERATION_COORDINATOR.getByName(job.cache.key);
        await runInDurableObject(stub, async (coordinator, state) => {
            const result = coordinator.startAndWait(
                job,
                new Response('{"prompt":"test"}').body ?? undefined,
            );
            await waitForAlarm(state);
            await state.storage.delete("body:0");
            await coordinator.alarm();
            await state.storage.deleteAlarm();
            expect(await result).toMatchObject({
                status: "failed",
                error: { httpStatus: 503 },
            });
        });
        expect(outbound).not.toHaveBeenCalled();
        expect(await getUserBalance(drizzle(env.DB), userId)).toEqual(before);
        expect(await env.MEDIA.has(job.cache.key)).toBe(false);
    });

    it("persists request bodies larger than one storage value", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `test-${crypto.randomUUID()}`,
        );
        const status = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                const result = coordinator.startAndWait(
                    testJob(`large-${crypto.randomUUID()}`, "POST"),
                    new Response("x".repeat(2_100_000)).body ?? undefined,
                );
                await waitForAlarm(state);
                await coordinator.alarm();
                await state.storage.deleteAlarm();
                return (await result).status;
            },
        );

        expect(status).toBe("failed");
        const remaining = await runInDurableObject(
            stub,
            async (_coordinator, state) => ({
                keys: [...(await state.storage.list()).keys()],
                alarm: await state.storage.getAlarm(),
            }),
        );
        expect(remaining).toEqual({ keys: [], alarm: null });
    });

    // Ported from #17353 (tomdacatto).
    it("remembers a failed async job for a day, then forgets it", async () => {
        const now = Date.now() + 60_000;
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        const stub = env.GENERATION_COORDINATOR.getByName(
            `async-${crypto.randomUUID()}`,
        );
        const seen = await runInDurableObject(
            stub,
            async (coordinator, state) => {
                await coordinator.submit(
                    testJob(`async-${crypto.randomUUID()}`),
                );
                const queued = await coordinator.status("user-1");
                const notTheirs = await coordinator.status("user-2");
                // A job the alarm finds already started fails closed.
                await state.storage.put("job", {
                    ...(await state.storage.get<object>("job")),
                    started: true,
                });
                await coordinator.alarm();
                const failed = await coordinator.status("user-1");
                const expiresAt = await state.storage.getAlarm();
                clock.mockReturnValue(now + 24 * 60 * 60 * 1_000);
                await coordinator.alarm();
                const forgotten = await coordinator.status("user-1");
                await state.storage.deleteAlarm();
                return {
                    queued,
                    notTheirs,
                    failed,
                    expiresAt,
                    forgotten,
                    left: [...(await state.storage.list()).keys()],
                };
            },
        );
        expect(seen.queued).toMatchObject({
            status: "pending",
            ownerIds: ["user-1"],
        });
        expect(seen.notTheirs).toBeNull();
        expect(seen.failed).toMatchObject({
            status: "failed",
            error: {
                httpStatus: 503,
                message: "Detached generation was interrupted",
            },
        });
        expect(seen.expiresAt).toBe(now + 24 * 60 * 60 * 1_000);
        expect(seen.forgotten).toBeNull();
        expect(seen.left).toEqual([]);
    });
});
