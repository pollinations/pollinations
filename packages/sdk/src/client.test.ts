import { once } from "node:events";
import { createServer, type Server } from "node:http";
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    expectTypeOf,
    it,
    vi,
} from "vitest";
import { Pollinations } from "./client.js";
import {
    chat,
    configure,
    embeddings,
    generateAudio,
    generateImage,
    generateText,
    generateVideo,
    getModels,
    resetClient,
    transcribe,
} from "./helpers.js";
import type { DailyUsageRecord, EmbeddingInput, UsageRecord } from "./index.js";
import { PollinationsError } from "./types.js";

// Build a minimal Response-like object good enough for the client paths.
function makeResponse(
    body: unknown,
    init: {
        ok?: boolean;
        status?: number;
        contentType?: string;
        kind?: "json" | "binary" | "stream";
        headers?: Record<string, string>;
    } = {},
): Response {
    const {
        ok = true,
        status = 200,
        contentType = "application/json",
        kind = "json",
        headers = {},
    } = init;

    const headerMap = new Map<string, string>(
        Object.entries({ "content-type": contentType, ...headers }).map(
            ([k, v]) => [k.toLowerCase(), v],
        ),
    );

    const resp: Record<string, unknown> = {
        ok,
        status,
        headers: {
            get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
        },
        json: async () => body,
        text: async () =>
            typeof body === "string" ? body : JSON.stringify(body),
        arrayBuffer: async () => new ArrayBuffer(8),
    };

    if (kind === "stream") {
        const encoder = new TextEncoder();
        const chunks = Array.isArray(body)
            ? body.map((chunk) => encoder.encode(String(chunk)))
            : typeof body === "string"
              ? [encoder.encode(body)]
              : [];
        let i = 0;
        resp.body = {
            getReader: () => ({
                read: async () =>
                    i < chunks.length
                        ? { done: false, value: chunks[i++] }
                        : { done: true, value: undefined },
                releaseLock: () => {},
                cancel: async () => {},
            }),
        };
    }

    return resp as unknown as Response;
}

function newClient() {
    return new Pollinations({
        apiKey: "sk_test",
        baseUrl: "https://example.test",
    });
}

const nativeFetch = globalThis.fetch;

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    resetClient();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe("Convenience helpers", () => {
    beforeEach(() => {
        configure({ apiKey: "sk_test", baseUrl: "https://example.test" });
    });

    it("makes one request per media helper without inventing a seed", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(null, {
                kind: "binary",
                contentType: "application/octet-stream",
            }),
        );

        await generateImage("a cat");
        await generateVideo("a cat running");
        await generateAudio("hello");

        expect(fetchMock).toHaveBeenCalledTimes(3);
        for (const [url] of fetchMock.mock.calls) {
            expect(new URL(url as string).searchParams.has("seed")).toBe(false);
        }
    });

    it.each([true, false])(
        "preserves text options and response metadata in raw mode (json: %s)",
        async (json) => {
            const response = {
                id: "chatcmpl-test",
                object: "chat.completion",
                created: 1,
                model: "actual-model",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: '{"ok":true}' },
                        finish_reason: "stop",
                    },
                ],
                usage: {
                    prompt_tokens: 2,
                    completion_tokens: 3,
                    total_tokens: 5,
                },
            };
            fetchMock.mockResolvedValue(makeResponse(response));
            const options = {
                systemPrompt: "be concise",
                model: "openai",
                temperature: 0.5,
                maxTokens: 42,
                frequencyPenalty: 0.25,
                presencePenalty: -0.25,
                seed: -1,
                json,
            };

            await expect(generateText("hello", options)).resolves.toBe(
                '{"ok":true}',
            );
            await expect(
                generateText("hello", { ...options, raw: true }),
            ).resolves.toMatchObject({
                ...response,
                text: '{"ok":true}',
                tokens: { input: 2, output: 3, total: 5 },
                actualModel: "actual-model",
                requestId: "chatcmpl-test",
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            const expectedBody = {
                messages: [
                    { role: "system", content: "be concise" },
                    { role: "user", content: "hello" },
                ],
                model: "openai",
                temperature: 0.5,
                max_tokens: 42,
                frequency_penalty: 0.25,
                presence_penalty: -0.25,
                seed: -1,
                stream: false,
                ...(json ? { response_format: { type: "json_object" } } : {}),
            };
            expect(fetchMock.mock.calls.map(bodyOf)).toEqual([
                expectedBody,
                expectedBody,
            ]);
        },
    );

    it.each([false, true])(
        "rejects an empty text prompt before dispatch (raw: %s)",
        async (raw) => {
            fetchMock.mockResolvedValue(
                makeResponse({ choices: [{ message: { content: "ok" } }] }),
            );

            await expect(generateText("", { raw })).rejects.toMatchObject({
                code: "INVALID_INPUT",
                status: 400,
                message: "Prompt is required and must be a string",
            });
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("types the result of generateText by the raw option", async () => {
        vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
            makeResponse({ choices: [{ message: { content: "ok" } }] }),
        );

        // No casts: `npm run typecheck` fails if either type is a union.
        const text = await generateText("hello");
        expect(text.toUpperCase()).toBe("OK");
        const full = await generateText("hello", { raw: true });
        expect(full.text).toBe("ok");
    });

    it("makes one request per text helper without inventing a seed", async () => {
        const response = {
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 1,
            model: "test",
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                },
            ],
        };
        fetchMock.mockResolvedValue(makeResponse(response));

        await generateText("hello");
        await generateText("hello", { raw: true });
        await chat([{ role: "user", content: "hello" }]);

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(fetchMock.mock.calls.map((call) => bodyOf(call).seed)).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });
});

// Helper: pull the seed query param from an image/video GET URL.
function seedFromUrl(url: string): string | null {
    return new URL(url).searchParams.get("seed");
}

// Helper: parse the JSON body of a POST fetch call.
function bodyOf(call: unknown[]): Record<string, unknown> {
    const init = call[1] as RequestInit;
    return JSON.parse(init.body as string) as Record<string, unknown>;
}

describe("Pollinations request attempts", () => {
    it.each([
        ["text", undefined],
        ["text", new Error("Caller cancelled")],
        ["chat", undefined],
        ["chat", new Error("Caller cancelled")],
    ] as const)(
        "%s rejects an already-aborted signal before dispatch (reason: %s)",
        async (method, reason) => {
            const client = newClient();
            const controller = new AbortController();
            controller.abort(reason);
            fetchMock.mockResolvedValue(
                makeResponse({
                    choices: [{ message: { content: "unexpected response" } }],
                }),
            );

            const options = { signal: controller.signal };
            const request =
                method === "text"
                    ? client.text("hello", options)
                    : client.chat(
                          [{ role: "user", content: "hello" }],
                          options,
                      );

            await expect(request).rejects.toBeInstanceOf(PollinationsError);
            await expect(request).rejects.toMatchObject({
                code: "CANCELLED",
                status: 499,
                message: "Request was cancelled",
            });
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("cancels an in-flight request when the caller aborts", async () => {
        const controller = new AbortController();
        fetchMock.mockImplementation(
            (_url: string, init: RequestInit) =>
                new Promise<Response>((_, reject) => {
                    init.signal?.addEventListener("abort", () => {
                        reject(new DOMException("Aborted", "AbortError"));
                    });
                }),
        );

        const request = newClient().text("hello", {
            signal: controller.signal,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        controller.abort();

        await expect(request).rejects.toBeInstanceOf(PollinationsError);
        await expect(request).rejects.toMatchObject({
            code: "CANCELLED",
            status: 499,
            message: "Request was cancelled",
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    for (const outcome of ["success", "http error", "parse error"] as const) {
        it(`cleans up cancellation and timeout after ${outcome}`, async () => {
            vi.useFakeTimers();
            const controller = new AbortController();
            const add = vi.spyOn(controller.signal, "addEventListener");
            const remove = vi.spyOn(controller.signal, "removeEventListener");
            fetchMock.mockResolvedValue(
                new Response(
                    outcome === "parse error"
                        ? "invalid json"
                        : JSON.stringify({ choices: [] }),
                    { status: outcome === "http error" ? 503 : 200 },
                ),
            );
            const request = newClient().chat(
                [{ role: "user", content: "test" }],
                { signal: controller.signal },
            );
            if (outcome === "success")
                await expect(request).resolves.toEqual({ choices: [] });
            else if (outcome === "http error")
                await expect(request).rejects.toMatchObject({ status: 503 });
            else await expect(request).rejects.toBeInstanceOf(SyntaxError);
            expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
            expect(vi.getTimerCount()).toBe(0);
            const requestSignal = fetchMock.mock.calls[0][1]
                .signal as AbortSignal;
            controller.abort();
            expect(requestSignal.aborted).toBe(false);
        });
    }

    it("does not turn the stream header timeout into a stream deadline", async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValue(
            makeResponse(
                'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n',
                { kind: "stream" },
            ),
        );
        const client = new Pollinations({ apiKey: "local-test", timeout: 50 });
        const stream = client.chatStream([{ role: "user", content: "test" }]);
        await expect(stream.next()).resolves.toMatchObject({ done: false });
        await vi.advanceTimersByTimeAsync(100);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
        await expect(stream.next()).resolves.toMatchObject({ done: true });
    });

    it.each(["video", "model3d"] as const)(
        "keeps %s requests alive until the 20-minute default timeout",
        async (method) => {
            vi.useFakeTimers();
            let aborted = false;
            fetchMock.mockImplementation(
                (_url: string, init: RequestInit) =>
                    new Promise<Response>((_, reject) => {
                        init.signal?.addEventListener("abort", () => {
                            aborted = true;
                            reject(new DOMException("Aborted", "AbortError"));
                        });
                    }),
            );

            const request = newClient()[method]("a long-running scene");
            const assertion = expect(request).rejects.toMatchObject({
                code: "TIMEOUT",
                status: 408,
                message: "Request timed out after 1200000ms",
            });

            await vi.advanceTimersByTimeAsync(1_200_000 - 1);
            expect(aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            await assertion;
            expect(aborted).toBe(true);
        },
    );

    it("does not retry uploads after a network failure", async () => {
        const client = newClient();
        fetchMock.mockRejectedValue(new Error("boom"));

        await expect(client.upload(new ArrayBuffer(8))).rejects.toThrow("boom");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("returns API errors directly with server-provided Retry-After", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(
                { error: { message: "slow down", code: "RATE_LIMITED" } },
                {
                    ok: false,
                    status: 429,
                    headers: { "Retry-After": "900" },
                },
            ),
        );

        await expect(client.image("a cat")).rejects.toMatchObject({
            code: "RATE_LIMITED",
            status: 429,
            retryAfter: 900,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not invent Retry-After when the header is absent", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(
                { error: { message: "slow down", code: "RATE_LIMITED" } },
                { ok: false, status: 429 },
            ),
        );

        let error: PollinationsError | undefined;
        try {
            await client.image("a cat");
        } catch (caught) {
            if (caught instanceof PollinationsError) error = caught;
        }

        expect(error).toBeInstanceOf(PollinationsError);
        expect(error?.retryAfter).toBeUndefined();
    });
});

describe("Pollinations media upload", () => {
    it("serializes tags in the multipart request", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse({
                id: "media-id",
                url: "https://media.pollinations.ai/media-id",
                contentType: "image/png",
                size: 8,
                tags: ["cats", "gallery"],
            }),
        );

        const result = await client.upload(new ArrayBuffer(8), {
            contentType: "image/png",
            name: "cat.png",
            tags: ["cats", "gallery"],
        });

        const request = fetchMock.mock.calls[0][1] as RequestInit;
        const formData = request.body as FormData;
        expect(formData.get("tags")).toBe("cats,gallery");
        expect(result.tags).toEqual(["cats", "gallery"]);
    });

    it.each([null, [], "text", 42])(
        "rejects a non-object upload body: %j",
        async (payload) => {
            fetchMock.mockResolvedValue(makeResponse(payload));

            await expect(
                newClient().upload(new ArrayBuffer(8)),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it("honors explicit upload content type for blobs and files", async () => {
        fetchMock.mockResolvedValue(makeResponse({ id: "media-id" }));
        for (const data of [
            new Blob(["fixture"]),
            new File(["fixture"], "sample.png", {
                type: "application/octet-stream",
            }),
        ]) {
            await newClient().upload(data, { contentType: "image/png" });
            const form = fetchMock.mock.calls.at(-1)?.[1].body as FormData;
            const part = form.get("file") as File;
            expect(part.type).toBe("image/png");
            expect(part.name).toBe(data instanceof File ? data.name : "upload");
            expect(await part.text()).toBe("fixture");
        }
    });

    it("keeps an uploaded file's name", async () => {
        fetchMock.mockResolvedValue(makeResponse({ id: "media-id" }));

        await newClient().upload(new File(["video"], "holiday.mp4"));

        const formData = fetchMock.mock.calls[0][1].body as FormData;
        expect((formData.get("file") as File).name).toBe("holiday.mp4");
    });
});

describe("audio inputs", () => {
    it.each(["wav", "pcm", "flac"] as const)(
        "sends an explicit %s response format to the speech endpoint",
        async (responseFormat) => {
            fetchMock.mockResolvedValue(
                makeResponse(null, { contentType: "audio/test" }),
            );

            await newClient().audioSpeech("hello", { responseFormat });

            expect(fetchMock.mock.calls[0][0]).toBe(
                "https://example.test/v1/audio/speech",
            );
            expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
                input: "hello",
                response_format: responseFormat,
            });
        },
    );

    it("sends music and style options on both audio endpoints", async () => {
        fetchMock.mockImplementation(async () =>
            makeResponse(null, { contentType: "audio/wav" }),
        );
        const options = {
            instrumental: true,
            instructions: "calm",
            responseFormat: "wav" as const,
            safe: true,
        };
        await newClient().audio("lofi beats", options);
        await newClient().audioSpeech("hello", { ...options, speed: 1.5 });

        const url = new URL(fetchMock.mock.calls[0][0]);
        expect(Object.fromEntries(url.searchParams)).toEqual({
            instrumental: "true",
            instructions: "calm",
            response_format: "wav",
            safe: "true",
        });
        expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
            input: "hello",
            instrumental: true,
            instructions: "calm",
            response_format: "wav",
            safe: true,
            speed: 1.5,
        });
    });

    it("sends safe in the chat body", async () => {
        fetchMock.mockResolvedValue(
            makeResponse({ choices: [{ message: { content: "ok" } }] }),
        );
        await newClient().chat([{ role: "user", content: "hi" }], {
            safe: true,
        });
        expect(bodyOf(fetchMock.mock.calls[0]).safe).toBe(true);
    });

    it("sends a reference video in the speech body", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(null, { contentType: "audio/mpeg" }),
        );
        const referenceVideo = "https://media.pollinations.ai/clip.mp4";
        await newClient().audioSpeech("footsteps", {
            model: "sfx-model",
            referenceVideo,
        });
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
            input: "footsteps",
            model: "sfx-model",
            reference_video: referenceVideo,
        });
    });

    it("sends reference audio, duration and seed in the speech body", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(null, { contentType: "audio/mpeg" }),
        );
        const referenceAudio = "https://media.pollinations.ai/reference.wav";
        await newClient().audioSpeech("a melody", {
            model: "music-model",
            referenceAudio,
            duration: 3,
            seed: 42,
        });
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
            input: "a melody",
            model: "music-model",
            reference_audio: referenceAudio,
            duration: 3,
            seed: 42,
        });
    });

    it("sends the selected stem variation as multipart and returns a ZIP", async () => {
        fetchMock.mockResolvedValue(
            new Response(new Blob(["archive"], { type: "application/zip" })),
        );
        const zip = await newClient().separateStems(
            new File(["music"], "music.wav"),
            { model: "catalog-model", stemVariationId: "two_stems_v1" },
        );
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://example.test/alpha/audio/stem-separation");
        expect(init.body.get("file").name).toBe("music.wav");
        expect(init.body.get("stem_variation_id")).toBe("two_stems_v1");
        expect(init.body.get("model")).toBe("catalog-model");
        expect(zip.type).toBe("application/zip");
        expect(await zip.text()).toBe("archive");
    });

    it.each(["voice-changer", "voice-isolator"] as const)(
        "posts the original file to %s without a text prompt",
        async (operation) => {
            fetchMock.mockResolvedValue(
                makeResponse(null, { contentType: "audio/wav" }),
            );
            const file = new File(["sample audio"], "sample.wav", {
                type: "audio/wav",
            });
            const result = await newClient().audioTransform(file, {
                operation,
                model: "catalog-model",
                voice: "alloy",
                responseFormat: "wav",
            });
            const [url, init] = fetchMock.mock.calls[0];
            expect(url).toBe(`https://example.test/v1/audio/${operation}`);
            expect(init.method).toBe("POST");
            expect(init.headers["Content-Type"]).toBeUndefined();
            expect(init.body.get("model")).toBe("catalog-model");
            expect(init.body.get("voice")).toBe(
                operation === "voice-changer" ? "alloy" : null,
            );
            expect(init.body.get("response_format")).toBe(
                operation === "voice-changer" ? "wav" : null,
            );
            const uploaded = init.body.get("audio") as File;
            expect(uploaded.name).toBe("sample.wav");
            expect(uploaded.type).toBe("audio/wav");
            expect(await uploaded.text()).toBe("sample audio");
            expect(result.contentType).toBe("audio/wav");
        },
    );
});

describe("Pollinations server-owned defaults", () => {
    it("omits unset models from URL requests", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(null, {
                kind: "binary",
                contentType: "application/octet-stream",
            }),
        );

        await client.image("a cat");
        await client.video("a cat running");

        expect(fetchMock).toHaveBeenCalledTimes(2);
        for (const [url] of fetchMock.mock.calls) {
            expect(new URL(url as string).searchParams.has("model")).toBe(
                false,
            );
        }
    });

    it("omits unset models from JSON requests", async () => {
        const client = newClient();
        const completion = {
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 1,
            model: "server-default",
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                },
            ],
        };
        const stream =
            'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n';
        fetchMock
            .mockResolvedValueOnce(
                makeResponse({ data: [{ b64_json: "AAAA" }] }),
            )
            .mockResolvedValueOnce(
                makeResponse({ data: [{ b64_json: "AAAA" }] }),
            )
            .mockResolvedValueOnce(makeResponse(completion))
            .mockResolvedValueOnce(
                makeResponse(stream, {
                    kind: "stream",
                    contentType: "text/event-stream",
                }),
            )
            .mockResolvedValueOnce(makeResponse(completion))
            .mockResolvedValueOnce(
                makeResponse(stream, {
                    kind: "stream",
                    contentType: "text/event-stream",
                }),
            )
            .mockResolvedValueOnce(
                makeResponse(null, {
                    kind: "binary",
                    contentType: "audio/mpeg",
                }),
            );

        await client.imageGenerate("a cat");
        await client.imageEdit("make it blue", {
            image: "https://example.test/cat.png",
        });
        await client.text("hello");
        for await (const _ of client.textStream("hello")) {
            // consume stream
        }
        await client.chat([{ role: "user", content: "hello" }]);
        for await (const _ of client.chatStream([
            { role: "user", content: "hello" },
        ])) {
            // consume stream
        }
        await client.audioSpeech("hello");

        expect(fetchMock).toHaveBeenCalledTimes(7);
        expect(fetchMock.mock.calls.map((call) => bodyOf(call).model)).toEqual(
            Array(7).fill(undefined),
        );
        expect(bodyOf(fetchMock.mock.calls[6]).voice).toBeUndefined();
    });

    it.each([
        { type: "duration", seconds: 1 },
        {
            type: "tokens",
            input_tokens: 20,
            input_token_details: { audio_tokens: 18, text_tokens: 2 },
            output_tokens: 3,
            total_tokens: 23,
        },
    ])(
        "sends the speaker hint and returns gateway diarization with $type usage",
        async (usage) => {
            configure({ apiKey: "sk_test", baseUrl: "https://example.test" });
            const result = {
                task: "transcribe",
                duration: 1,
                text: "Hello.",
                usage,
                segments: [
                    {
                        type: "transcript.text.segment",
                        id: "seg_001",
                        speaker: "A",
                        text: "Hello.",
                        start: 0,
                        end: 1,
                    },
                ],
            };
            fetchMock.mockResolvedValue(makeResponse(result));
            const audio = new Blob(["audio"], { type: "audio/wav" });
            const options = {
                responseFormat: "diarized_json",
                speakersExpected: 2,
            } as const;

            const direct = await newClient().transcribe(audio, options);
            const helper = await transcribe(audio, options);
            for (const response of [direct, helper]) {
                const task: "transcribe" = response.task;
                const duration: number = response.duration;
                const details =
                    response.usage.type === "tokens"
                        ? response.usage.total_tokens
                        : response.usage.seconds;
                expect(task).toBe("transcribe");
                expect(duration).toBe(1);
                expect(details).toBe(usage.type === "tokens" ? 23 : 1);
                expect(response).toEqual(result);
            }
            for (const [, request] of fetchMock.mock.calls) {
                const form = request.body as FormData;
                expect(form.get("response_format")).toBe("diarized_json");
                expect(form.get("speakers_expected")).toBe("2");
            }
        },
    );

    it.each([null, [], "text", 42])(
        "rejects a non-object transcription body: %j",
        async (payload) => {
            fetchMock.mockResolvedValue(makeResponse(payload));

            await expect(
                newClient().transcribe(new ArrayBuffer(8)),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it("omits an unset transcription model", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(makeResponse({ text: "hello" }));

        await client.transcribe(new ArrayBuffer(8));

        const request = fetchMock.mock.calls[0][1] as RequestInit;
        expect((request.body as FormData).has("model")).toBe(false);
    });

    // Azure's gpt-transcribe rejects a WAV upload named audio.mp3.
    it("uses matching filenames for transcription uploads", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(makeResponse({ text: "hello" }));

        await client.transcribe(
            new File([new Uint8Array(8)], "clip.wav", { type: "audio/wav" }),
        );
        await client.transcribe(new ArrayBuffer(8));
        await client.transcribe(
            new Blob(["RIFF sample audio"], { type: "audio/wav" }),
        );
        await client.transcribe(
            new Blob(["WebM sample audio"], { type: "audio/webm;codecs=opus" }),
        );

        const files = fetchMock.mock.calls.map(
            ([, request]) =>
                ((request as RequestInit).body as FormData).get("file") as File,
        );
        expect(files.map((file) => file.name)).toEqual([
            "clip.wav",
            "audio.mp3",
            "audio.wav",
            "audio.webm",
        ]);
        expect(files.map((file) => file.type)).toEqual([
            "audio/wav",
            "audio/mpeg",
            "audio/wav",
            "audio/webm;codecs=opus",
        ]);
        expect(await files[2].text()).toBe("RIFF sample audio");
        expect(await files[3].text()).toBe("WebM sample audio");
    });
});

describe("Pollinations media credentials", () => {
    it("sends the key only in the Authorization header", async () => {
        const storedUrl = "https://media.pollinations.ai/stored-media";
        fetchMock.mockResolvedValue(
            makeResponse(null, {
                kind: "binary",
                headers: { link: `<${storedUrl}>; rel="enclosure"` },
            }),
        );
        const client = newClient();

        const image = await client.image("an owl", { seed: 1 });
        const video = await client.video("an owl flies", { duration: 4 });
        await client.audio("hello", { voice: "nova" });

        expect(fetchMock).toHaveBeenCalledTimes(3);
        for (const [url, init] of fetchMock.mock.calls) {
            expect(new URL(url as string).searchParams.has("key")).toBe(false);
            expect((init as RequestInit).headers).toMatchObject({
                Authorization: "Bearer sk_test",
            });
        }
        expect(image.url).toBe(storedUrl);
        expect(video.url).toBe(storedUrl);
    });
});

describe("Pollinations video reference media", () => {
    it("videoUrl returns the stored media enclosure URL for sharing", async () => {
        const storedUrl = "https://media.pollinations.ai/0123456789abcdef.mp4";
        fetchMock
            .mockResolvedValueOnce(
                new Response(new Uint8Array([0, 1]), {
                    headers: {
                        "Content-Type": "video/mp4",
                        Link: `<${storedUrl}>; rel="enclosure"`,
                    },
                }),
            )
            .mockImplementation(() =>
                Promise.resolve(
                    new Response(new Uint8Array([0, 1]), {
                        headers: { "Content-Type": "video/mp4" },
                    }),
                ),
            );
        const client = newClient();
        // The gateway's enclosure identifies the stored file, not a generation request.
        expect(
            await client.videoUrl("A cat playing piano", {
                model: "veo",
                duration: 4,
            }),
        ).toBe(storedUrl);
        expect(await client.video("A cat playing piano")).toEqual({
            buffer: new Uint8Array([0, 1]).buffer,
            contentType: "video/mp4",
            url: undefined,
        });
        await expect(
            client.videoUrl("A cat playing piano"),
        ).rejects.toMatchObject({
            code: "NO_VIDEO_URL",
        });
    });

    it.each([false, true])(
        "sends guidance URLs (arrays: %s)",
        async (arrays) => {
            const urls = [
                "https://media.example/ref,one?size=large&tag=a b",
                "https://media.example/ref-two",
            ];
            const references = arrays ? urls : urls[0];
            fetchMock.mockResolvedValue(
                makeResponse(null, {
                    kind: "binary",
                    contentType: "video/mp4",
                }),
            );

            await newClient().video("a guided scene", {
                referenceImages: references,
                referenceVideos: references,
                referenceAudios: references,
                referenceImage: "https://media.example/start.png",
            });

            const [requestUrl] = fetchMock.mock.calls[0];
            const url = new URL(requestUrl as string);
            const expected = arrays ? urls.join("|") : urls[0];
            for (const name of [
                "reference_images",
                "reference_videos",
                "reference_audios",
            ]) {
                expect(url.searchParams.get(name)).toBe(expected);
            }
            expect(url.searchParams.get("image")).toBe(
                "https://media.example/start.png",
            );
            expect([...url.searchParams.keys()].sort()).toEqual([
                "image",
                "reference_audios",
                "reference_images",
                "reference_videos",
            ]);
        },
    );

    it.each([
        undefined,
        "https://media.example/start.png",
        ["https://media.example/start.png", "https://media.example/end.png"],
    ])(
        "omits guidance and preserves frame images: %s",
        async (referenceImage) => {
            fetchMock.mockResolvedValue(makeResponse(null, { kind: "binary" }));
            await newClient().video("a scene", { referenceImage });

            const url = new URL(fetchMock.mock.calls[0][0] as string);
            expect(url.searchParams.get("image")).toBe(
                Array.isArray(referenceImage)
                    ? referenceImage.join("|")
                    : (referenceImage ?? null),
            );
            for (const name of [
                "reference_images",
                "reference_videos",
                "reference_audios",
            ]) {
                expect(url.searchParams.has(name)).toBe(false);
            }
        },
    );

    it("sends animation parameters only when requested", async () => {
        fetchMock.mockResolvedValue(makeResponse(null, { kind: "binary" }));
        const client = newClient();
        await client.image("a loop", {
            outputFormat: "gif",
            frameCount: 8,
            frameDurationMs: 120,
        });
        await client.image("a loop");

        const queries = fetchMock.mock.calls.map(
            ([url]) => new URL(url as string).searchParams,
        );
        for (const [key, value] of Object.entries({
            output_format: "gif",
            frame_count: "8",
            frame_duration_ms: "120",
        })) {
            expect(queries[0].get(key)).toBe(value);
            expect(queries[1].has(key)).toBe(false);
        }
    });

    it("serializes multiple reference images using pipe delimiter for image generation", async () => {
        fetchMock.mockResolvedValue(makeResponse(null, { kind: "binary" }));
        const references = [
            "https://media.example/ref1.png?v=1",
            "https://media.example/ref2.png?v=2",
        ];
        await newClient().image("a scene", { referenceImage: references });

        const url = new URL(fetchMock.mock.calls[0][0] as string);
        expect(url.searchParams.get("image")).toBe(references.join("|"));
    });
});

describe("Pollinations seed handling", () => {
    it("passes seed and model-specific video duration through URL requests", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(null, {
                kind: "binary",
                contentType: "application/octet-stream",
            }),
        );

        await client.image("a cat", { seed: -1, resolution: "2k" });
        await client.video("a long scene", {
            model: "alibaba/wan-2.6",
            duration: 15,
            resolution: "1080p",
            seed: -1,
        });

        const imageUrl = new URL(fetchMock.mock.calls[0][0] as string);
        const videoUrl = new URL(fetchMock.mock.calls[1][0] as string);
        expect(seedFromUrl(imageUrl.toString())).toBe("-1");
        expect(imageUrl.searchParams.get("resolution")).toBe("2k");
        expect(videoUrl.searchParams.get("seed")).toBe("-1");
        expect(videoUrl.searchParams.get("duration")).toBe("15");
        expect(videoUrl.searchParams.get("resolution")).toBe("1080p");
    });

    it("passes seed through text and chat requests consistently", async () => {
        const client = newClient();
        const stream =
            'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n';
        fetchMock
            .mockResolvedValueOnce(
                makeResponse({ choices: [{ message: { content: "ok" } }] }),
            )
            .mockResolvedValueOnce(
                makeResponse(stream, {
                    kind: "stream",
                    contentType: "text/event-stream",
                }),
            )
            .mockResolvedValueOnce(
                makeResponse({ choices: [{ message: { content: "ok" } }] }),
            )
            .mockResolvedValueOnce(
                makeResponse(stream, {
                    kind: "stream",
                    contentType: "text/event-stream",
                }),
            );

        await client.text("hello", { seed: -1 });
        for await (const _ of client.textStream("hello", { seed: -1 })) {
            // consume stream
        }
        await client.chat([{ role: "user", content: "hi" }], { seed: -1 });
        for await (const _ of client.chatStream(
            [{ role: "user", content: "hi" }],
            { seed: -1 },
        )) {
            // consume stream
        }

        expect(fetchMock.mock.calls.map((call) => bodyOf(call).seed)).toEqual([
            -1, -1, -1, -1,
        ]);
    });

    it("chat() serializes the standard reasoning effort option", async () => {
        const client = newClient();

        fetchMock.mockResolvedValue(
            makeResponse({ choices: [{ message: { content: "ok" } }] }),
        );

        await client.chat([{ role: "user", content: "hi" }], {
            reasoningEffort: "medium",
        });

        const body = bodyOf(fetchMock.mock.calls[0]);
        expect(body.reasoning_effort).toBe("medium");
        expect("thinking" in body).toBe(false);
        expect("thinking_budget" in body).toBe(false);
    });
});

const EMBEDDINGS_RESPONSE = {
    object: "list",
    data: [{ object: "embedding", embedding: [0.1, -0.2, 0.3], index: 0 }],
    model: "gemini-2",
    usage: { prompt_tokens: 2, total_tokens: 2 },
};

describe("Pollinations.embeddings", () => {
    it("posts an OpenAI-compatible request to /v1/embeddings", async () => {
        const response = {
            ...EMBEDDINGS_RESPONSE,
            data: [
                {
                    object: "embedding",
                    embedding: "zczMPc3MTL6amZk+",
                    index: 0,
                },
            ],
        };
        fetchMock.mockResolvedValue(makeResponse(response));

        const result = await newClient().embeddings("Hello world", {
            model: "gemini-2",
            dimensions: 768,
            encodingFormat: "base64",
            taskType: "RETRIEVAL_QUERY",
            inputType: "query",
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://example.test/v1/embeddings");
        expect(init.method).toBe("POST");
        expect((init.headers as Record<string, string>).Authorization).toBe(
            "Bearer sk_test",
        );
        expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
            "application/json",
        );
        expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
            model: "gemini-2",
            input: "Hello world",
            dimensions: 768,
            encoding_format: "base64",
            task_type: "RETRIEVAL_QUERY",
            input_type: "query",
        });
        expect(result).toEqual(response);
        expect(result.usage.total_tokens).toBe(2);
    });

    it.each([null, [], "text", 42])(
        "rejects a non-object embeddings body: %j",
        async (payload) => {
            fetchMock.mockResolvedValue(makeResponse(payload));

            await expect(
                newClient().embeddings("Hello world"),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it("accepts a batch of strings and omits unset options", async () => {
        fetchMock.mockResolvedValue(makeResponse(EMBEDDINGS_RESPONSE));

        await newClient().embeddings(["first document", "second document"]);

        expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
            input: ["first document", "second document"],
        });
    });

    it("passes multimodal content parts and audio formats through unchanged", async () => {
        fetchMock.mockResolvedValue(makeResponse(EMBEDDINGS_RESPONSE));

        const input: EmbeddingInput = [
            { type: "text" as const, text: "a photo of a cat" },
            {
                type: "image_url" as const,
                image_url: { url: "https://example.com/cat.jpg" },
            },
            {
                type: "input_audio",
                input_audio: { data: "YXVkaW8=", format: "ogg" },
            },
        ];
        await newClient().embeddings(input);

        expect(bodyOf(fetchMock.mock.calls[0]).input).toEqual(input);
    });

    it.each(["", []])(
        "rejects empty input %j without a request",
        async (input) => {
            await expect(newClient().embeddings(input)).rejects.toMatchObject({
                code: "INVALID_INPUT",
                status: 400,
            });
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("surfaces API errors", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(
                { error: { message: "Insufficient balance" } },
                { ok: false, status: 402 },
            ),
        );

        await expect(
            newClient().embeddings("Hello world"),
        ).rejects.toBeInstanceOf(PollinationsError);
    });
});

describe("embeddings helper", () => {
    it("uses the configured client", async () => {
        configure({ apiKey: "sk_test", baseUrl: "https://example.test" });
        fetchMock.mockResolvedValue(makeResponse(EMBEDDINGS_RESPONSE));

        const result = await embeddings("Hello world");

        const [url] = fetchMock.mock.calls[0] as [string];
        expect(url).toBe("https://example.test/v1/embeddings");
        expect(result.model).toBe("gemini-2");
    });
});

describe("Pollinations chat routing", () => {
    it("serializes per-capability routing for chat requests", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse({ choices: [{ message: { content: "ok" } }] }),
        );

        await client.chat([{ role: "user", content: "hello" }], {
            model: "floret",
            routing: {
                text: "openai",
                web_search: "perplexity-fast",
                image_generation: "flux",
                image_editing: "nanobanana",
                video: "veo",
                audio: "elevenlabs",
            },
        });

        const body = bodyOf(fetchMock.mock.calls[0]);
        expect(body).toMatchObject({ model: "floret", stream: false });
        expect(body.metadata).toEqual({
            model: "openai",
            web_search: "perplexity-fast",
            image_generation: "flux",
            image_editing: "nanobanana",
            video: "veo",
            audio: "elevenlabs",
        });
        expect(body.routing).toBeUndefined();
    });

    it("serializes partial routing for streaming chat requests", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(
                'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
                {
                    kind: "stream",
                    contentType: "text/event-stream",
                },
            ),
        );

        for await (const _chunk of client.chatStream(
            [{ role: "user", content: "hello" }],
            {
                model: "floret",
                routing: { video: "veo" },
            },
        )) {
            // Consume the stream.
        }

        const body = bodyOf(fetchMock.mock.calls[0]);
        expect(body).toMatchObject({ model: "floret", stream: true });
        expect(body.metadata).toEqual({ video: "veo" });
        expect(body.routing).toBeUndefined();
    });

    it("omits routing when no override is provided", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse({ choices: [{ message: { content: "ok" } }] }),
        );

        await client.chat([{ role: "user", content: "hello" }], {
            model: "floret",
        });

        expect(bodyOf(fetchMock.mock.calls[0]).metadata).toBeUndefined();
    });
});

describe("Pollinations chat streaming", () => {
    it("passes request values and provider payloads through unchanged", async () => {
        const messages = [
            { role: "user" as const, content: "  keep this text  " },
        ];
        const routing = { text: "publisher/custom-model" };
        const payload = {
            model: "provider-reported-id",
            choices: [
                {
                    index: 0,
                    delta: {
                        content: "  answer  ",
                        reasoning: "provider detail",
                    },
                    finish_reason: "provider_finish",
                },
            ],
            usage: {
                prompt_tokens: 1,
                completion_tokens: 2,
                total_tokens: 3,
                provider_cost: 0.123,
            },
            provider_metadata: { region: "example", nested: [0, false, null] },
        };
        fetchMock.mockResolvedValue(
            new Response(
                `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,
            ),
        );
        const chunks = [];
        for await (const chunk of newClient().chatStream(messages, {
            model: "requested-alias",
            routing,
            seed: 0,
            temperature: 0,
        })) {
            chunks.push(chunk);
        }
        expect(chunks).toEqual([payload]);
        expectTypeOf(chunks[0].choices[0].finish_reason).toEqualTypeOf<
            string | null
        >();
        expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
            messages,
            model: "requested-alias",
            metadata: { model: "publisher/custom-model" },
            seed: 0,
            temperature: 0,
            stream: true,
        });
    });

    it.each(["\n", "\r", "\r\n"])(
        "preserves UTF-8 and tool/usage events split at every byte (%j)",
        async (newline) => {
            const events = [
                {
                    choices: [
                        {
                            index: 0,
                            delta: { content: "🌸 café" },
                            finish_reason: null,
                        },
                    ],
                },
                {
                    choices: [
                        {
                            index: 0,
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: "call_1",
                                        type: "function",
                                        function: {
                                            name: "search",
                                            arguments: "{}",
                                        },
                                    },
                                ],
                            },
                            finish_reason: "tool_calls",
                        },
                    ],
                },
                {
                    choices: [],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 3,
                        total_tokens: 5,
                    },
                },
            ];
            const sse = events
                .map(
                    (event) =>
                        `data:${JSON.stringify(event)}${newline}${newline}`,
                )
                .join("");
            const bytes = new TextEncoder().encode(
                `${sse}data: [DONE]${newline}${newline}`,
            );
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    for (const byte of bytes)
                        controller.enqueue(Uint8Array.of(byte));
                    controller.close();
                },
            });
            fetchMock.mockResolvedValue(new Response(body));

            const chunks = [];
            for await (const chunk of newClient().chatStream([
                { role: "user", content: "hello" },
            ])) {
                chunks.push(chunk);
            }

            expect(chunks).toEqual(events);
            expect(body.locked).toBe(false);
        },
    );

    it("rejects a chat stream that closes before completion instead of returning partial text", async () => {
        fetchMock.mockResolvedValue(
            new Response(
                'data: {"choices":[{"delta":{"content":"unfinished"},"finish_reason":null}]}\n\n',
                { headers: { "content-type": "text/event-stream" } },
            ),
        );

        const consume = async () => {
            for await (const _chunk of newClient().chatStream([
                { role: "user", content: "hello" },
            ])) {
                // Consume the stream through EOF.
            }
        };

        await expect(consume()).rejects.toMatchObject({
            name: "PollinationsError",
            code: "INCOMPLETE_STREAM",
            status: 502,
        });
    });

    it("discards an incomplete SSE event at EOF", async () => {
        const terminal = { choices: [{ delta: {}, finish_reason: "stop" }] };
        const event = { choices: [{ delta: { content: "last" } }] };
        fetchMock.mockResolvedValue(
            new Response(
                `data: ${JSON.stringify(terminal)}\n\ndata: ${JSON.stringify(event)}`,
            ),
        );

        const chunks = [];
        for await (const chunk of newClient().chatStream([
            { role: "user", content: "hello" },
        ])) {
            chunks.push(chunk);
        }

        expect(chunks).toEqual([terminal]);
    });

    it("does not guess event boundaries between complete JSON data lines", async () => {
        fetchMock.mockResolvedValue(
            new Response('data: {"choices":[]}\ndata: {"choices":[]}\n\n'),
        );

        await expect(
            newClient()
                .chatStream([{ role: "user", content: "hello" }])
                .next(),
        ).rejects.toMatchObject({ code: "MALFORMED_STREAM" });
    });

    it("cancels and releases the body when decoding fails", async () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode("data: [invalid-json]\n\n"),
                );
            },
            cancel,
        });
        fetchMock.mockResolvedValue(new Response(body));

        await expect(
            newClient()
                .chatStream([{ role: "user", content: "hello" }])
                .next(),
        ).rejects.toMatchObject({ code: "MALFORMED_STREAM" });
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
    });

    it("decodes SSE across chunk boundaries and ignores comment lines", async () => {
        const client = newClient();
        const chunk = {
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1,
            model: "floret",
            choices: [
                {
                    index: 0,
                    delta: { content: "ready" },
                    finish_reason: null,
                },
            ],
        };
        const json = JSON.stringify(chunk);
        const split = json.indexOf(',"choices"') + 1;
        fetchMock.mockResolvedValue(
            makeResponse(
                [
                    ": keep-alive\r",
                    `\n: ping\r\n\r\ndata: ${json.slice(0, split)}\r\ndata:${json.slice(split)}\r\n\r\ndata:[DONE]\r\n\r\n`,
                ],
                {
                    kind: "stream",
                    contentType: "text/event-stream",
                },
            ),
        );

        const chunks = [];
        for await (const chunk of client.chatStream([
            { role: "user", content: "transcribe this" },
        ])) {
            chunks.push(chunk);
        }

        expect(chunks).toEqual([chunk]);
    });

    it("ignores a repeated [DONE] instead of failing a complete response", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(
                'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\ndata: [DONE]\n\n',
                { kind: "stream", contentType: "text/event-stream" },
            ),
        );

        const chunks = [];
        for await (const chunk of client.chatStream([
            { role: "user", content: "hello" },
        ])) {
            chunks.push(chunk);
        }

        expect(chunks).toHaveLength(1);
    });

    it("cancels the response body when the consumer stops early", async () => {
        const client = newClient();
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        'data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":null}]}\n\n',
                    ),
                );
            },
            cancel() {
                cancelled = true;
            },
        });
        fetchMock.mockResolvedValue(
            new Response(body, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            }),
        );

        for await (const _chunk of client.chatStream([
            { role: "user", content: "hello" },
        ])) {
            break;
        }

        expect(cancelled).toBe(true);
    });

    it("surfaces stream errors instead of silently completing", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse(
                'data: {"error":{"message":"Agent failed"}}\n\ndata: [DONE]\n\n',
                {
                    kind: "stream",
                    contentType: "text/event-stream",
                },
            ),
        );

        const consume = async () => {
            for await (const _chunk of client.chatStream([
                { role: "user", content: "hello" },
            ])) {
                // Consume the stream.
            }
        };

        await expect(consume()).rejects.toMatchObject({
            code: "STREAM_ERROR",
            message: "Agent failed",
        });
    });

    it("cancels an active response body when the caller aborts", async () => {
        const client = newClient();
        const encoder = new TextEncoder();
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    encoder.encode(
                        'data: {"choices":[{"index":0,"delta":{"content":"started"},"finish_reason":null}]}\n\n',
                    ),
                );
            },
            cancel() {
                cancelled = true;
            },
        });
        fetchMock.mockResolvedValue(
            new Response(body, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            }),
        );
        const controller = new AbortController();
        const stream = client.chatStream([{ role: "user", content: "hello" }], {
            signal: controller.signal,
        });

        await expect(stream.next()).resolves.toMatchObject({
            value: { choices: [{ delta: { content: "started" } }] },
        });
        const pending = stream.next();
        controller.abort();

        await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
        expect(cancelled).toBe(true);
    });
});

describe("Pollinations simple text facade", () => {
    it("maps every simple text option to one canonical chat request", async () => {
        const client = newClient();
        fetchMock.mockResolvedValue(
            makeResponse({ choices: [{ message: { content: "ok" } }] }),
        );

        await expect(
            client.text("hello", {
                systemPrompt: "be concise",
                model: "openai",
                temperature: 0.5,
                maxTokens: 42,
                frequencyPenalty: 0.25,
                presencePenalty: -0.25,
                seed: -1,
                json: true,
            }),
        ).resolves.toBe("ok");

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
            messages: [
                { role: "system", content: "be concise" },
                { role: "user", content: "hello" },
            ],
            model: "openai",
            temperature: 0.5,
            max_tokens: 42,
            frequency_penalty: 0.25,
            presence_penalty: -0.25,
            seed: -1,
            stream: false,
            response_format: { type: "json_object" },
        });
    });

    it("streams only text deltas through the canonical chat parser", async () => {
        const client = newClient();
        const stream = [
            'data: {"choices":[{"delta":{"role":"assistant"}}]}',
            'data: {"choices":[{"delta":{"content":"hello"}}]}',
            'data: {"choices":[{"delta":{"content":""}}]}',
            "data: [DONE]",
            "",
        ].join("\n\n");
        fetchMock.mockResolvedValue(
            makeResponse(stream, {
                kind: "stream",
                contentType: "text/event-stream",
            }),
        );

        const chunks: string[] = [];
        for await (const chunk of client.textStream("hello", {
            json: true,
        })) {
            chunks.push(chunk);
        }

        expect(chunks).toEqual(["hello"]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(bodyOf(fetchMock.mock.calls[0])).toMatchObject({
            messages: [{ role: "user", content: "hello" }],
            stream: true,
            response_format: { type: "json_object" },
        });
    });

    it("surfaces streamed API errors instead of yielding invalid chunks", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(
                [
                    'data: {"error":{"message":"Upstream model unavailable"}}',
                    "data: [DONE]",
                    "",
                ].join("\n\n"),
                {
                    kind: "stream",
                    contentType: "text/event-stream",
                },
            ),
        );

        const consume = async () => {
            for await (const _chunk of newClient().chatStream([
                { role: "user", content: "hello" },
            ])) {
                // Consume the stream.
            }
        };

        await expect(consume()).rejects.toMatchObject({
            name: "PollinationsError",
            code: "STREAM_ERROR",
            status: 502,
            message: "Upstream model unavailable",
        });
    });

    it("accepts successful stream events with a null error", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(
                'data: {"error":null,"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n',
                { kind: "stream", contentType: "text/event-stream" },
            ),
        );
        const chunks: string[] = [];
        for await (const chunk of newClient().textStream("hello"))
            chunks.push(chunk);
        expect(chunks).toEqual(["hello"]);
    });

    it.each([
        [{ code: 400, message: "PROHIBITED_CONTENT" }, 400, "STREAM_ERROR"],
        [{ code: "429", message: "Rate limited" }, 429, "STREAM_ERROR"],
        [
            { code: "content_policy_violation", status: 422 },
            422,
            "content_policy_violation",
        ],
        [{ code: "usage_missing" }, 502, "usage_missing"],
        [{ code: 200 }, 502, "STREAM_ERROR"],
        [{ code: 600 }, 502, "STREAM_ERROR"],
        [{ code: 400.5 }, 502, "STREAM_ERROR"],
    ])(
        "preserves streamed error status and code: %j",
        async (error, status, code) => {
            fetchMock.mockResolvedValue(
                makeResponse(
                    `data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`,
                    { kind: "stream", contentType: "text/event-stream" },
                ),
            );
            const consume = async () => {
                for await (const _chunk of newClient().textStream("hello")) {
                    /* consume */
                }
            };
            await expect(consume()).rejects.toMatchObject({
                name: "PollinationsError",
                status,
                code,
            });
        },
    );

    it.each([undefined, null])(
        "rejects an error finish reason even with error=%s",
        async (error) => {
            fetchMock.mockResolvedValue(
                makeResponse(
                    `data: ${JSON.stringify({ error, choices: [{ delta: {}, finish_reason: "error" }] })}\n\ndata: [DONE]\n\n`,
                    { kind: "stream", contentType: "text/event-stream" },
                ),
            );
            const consume = async () => {
                for await (const _chunk of newClient().textStream("hello")) {
                    /* consume */
                }
            };
            await expect(consume()).rejects.toMatchObject({
                name: "PollinationsError",
                status: 502,
                code: "STREAM_ERROR",
            });
        },
    );

    it("rejects malformed stream events without choices", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(
                [
                    'data: {"provider_metadata":{"status":"ok"}}',
                    "data: [DONE]",
                    "",
                ].join("\n\n"),
                {
                    kind: "stream",
                    contentType: "text/event-stream",
                },
            ),
        );

        const consume = async () => {
            for await (const _chunk of newClient().chatStream([
                { role: "user", content: "hello" },
            ])) {
                // Consume the stream.
            }
        };

        await expect(consume()).rejects.toMatchObject({
            name: "PollinationsError",
            code: "MALFORMED_STREAM",
            status: 502,
        });
    });

    it.each([
        { kind: "null", choice: null },
        { kind: "string", choice: "unexpected" },
        { kind: "array", choice: ["unexpected"] },
    ])(
        "rejects malformed streaming choice rows ($kind) before yielding",
        async ({ choice }) => {
            fetchMock.mockResolvedValue(
                makeResponse(
                    `data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`,
                    { kind: "stream", contentType: "text/event-stream" },
                ),
            );
            const stream = newClient().chatStream([
                { role: "user", content: "hello" },
            ]);

            await expect(stream.next()).rejects.toMatchObject({
                name: "PollinationsError",
                code: "MALFORMED_STREAM",
                status: 502,
            });
        },
    );

    it("rejects invalid JSON in a stream", async () => {
        fetchMock.mockResolvedValue(
            makeResponse("data: [invalid-json]\n\n", {
                kind: "stream",
                contentType: "text/event-stream",
            }),
        );

        const consume = async () => {
            for await (const _chunk of newClient().chatStream([
                { role: "user", content: "hello" },
            ])) {
                // Consume the stream.
            }
        };

        await expect(consume()).rejects.toMatchObject({
            name: "PollinationsError",
            code: "MALFORMED_STREAM",
            status: 502,
        });
    });
    it("stops at DONE without waiting for EOF or inspecting trailing data", async () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        'data: {"choices":[]}\n\ndata: [DONE]\n\ndata: [not-json]\n\n',
                    ),
                );
                // Deliberately leave the connection open.
            },
            cancel,
        });
        fetchMock.mockResolvedValue(new Response(body));
        const chunks = [];
        for await (const chunk of newClient().chatStream([
            { role: "user", content: "hello" },
        ])) {
            chunks.push(chunk);
        }
        expect(chunks).toEqual([{ choices: [] }]);
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
    });
});

describe("Pollinations.imageEdit — response resolution (characterization)", () => {
    it("uploads a local image with its name and MIME type", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse({ data: [{ b64_json: "AAAA" }] }),
        );

        const file = new File(["local image"], "photo.png", {
            type: "image/png",
        });
        await newClient().imageEdit("make it blue", {
            image: file,
            model: "edit-model",
        });

        const request = fetchMock.mock.calls[0][1] as RequestInit;
        expect(new Headers(request.headers).has("content-type")).toBe(false);
        const form = request.body as FormData;
        expect(form).toBeInstanceOf(FormData);
        expect(form.get("prompt")).toBe("make it blue");
        expect(form.get("model")).toBe("edit-model");
        const uploaded = form.get("image") as File;
        expect(uploaded.name).toBe("photo.png");
        expect(uploaded.type).toBe("image/png");
        expect(await uploaded.text()).toBe("local image");
    });

    it("keeps mixed URL and Blob references in order", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse({ data: [{ b64_json: "AAAA" }] }),
        );

        const url = "https://in.test/a.png";
        await newClient().imageEdit("combine these", {
            image: [url, new Blob(["local image"], { type: "image/png" })],
        });

        const request = fetchMock.mock.calls[0][1] as RequestInit;
        const images = (request.body as FormData).getAll("image");
        expect(images).toHaveLength(2);
        expect(images[0]).toBe(url);
        expect((images[1] as Blob).type).toBe("image/png");
        expect(await (images[1] as Blob).text()).toBe("local image");
    });

    it("maps an image array to the OpenAI { image_url } shape the edits endpoint accepts", async () => {
        const client = newClient();

        // "AAAA" base64 decodes to 3 zero bytes — no follow-up download.
        fetchMock.mockResolvedValueOnce(
            makeResponse({ data: [{ b64_json: "AAAA" }] }),
        );

        await client.imageEdit("combine these", {
            image: ["https://in.test/a.png", "https://in.test/b.png"],
        });

        const request = fetchMock.mock.calls[0][1] as RequestInit;
        expect(JSON.parse(String(request.body)).image).toEqual([
            { image_url: "https://in.test/a.png" },
            { image_url: "https://in.test/b.png" },
        ]);
    });

    it("returns the resolved image item for a normal url response", async () => {
        const client = newClient();

        fetchMock
            .mockResolvedValueOnce(
                makeResponse({ data: [{ url: "https://img.test/x.png" }] }),
            )
            .mockResolvedValueOnce(
                makeResponse(null, {
                    kind: "binary",
                    contentType: "image/png",
                }),
            );

        const result = await client.imageEdit("make it blue", {
            image: "https://in.test/y.png",
        });

        expect(result.url).toBe("https://img.test/x.png");
        expect(result.contentType).toBe("image/png");
    });

    it("throws the API error when an image URL cannot be downloaded", async () => {
        const client = newClient();

        fetchMock
            .mockResolvedValueOnce(
                makeResponse({ data: [{ url: "https://img.test/x.png" }] }),
            )
            .mockResolvedValueOnce(
                makeResponse(
                    {
                        error: {
                            message: "Image not found",
                            code: "NOT_FOUND",
                        },
                    },
                    { ok: false, status: 404 },
                ),
            );

        await expect(client.imageEdit("make it blue")).rejects.toMatchObject({
            message: "Image not found",
            code: "NOT_FOUND",
            status: 404,
        });
    });

    it("returns the resolved image item for a b64_json response", async () => {
        const client = newClient();

        // "AAAA" base64 decodes to 3 zero bytes.
        fetchMock.mockResolvedValueOnce(
            makeResponse({ data: [{ b64_json: "AAAA" }] }),
        );

        const result = await client.imageEdit("make it blue");
        expect(result.contentType).toBe("image/png");
        expect(result.url).toBe("");
        expect(result.buffer.byteLength).toBe(3);
    });

    it("keeps the declared media type of a b64_json response", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse({
                data: [{ b64_json: "PHN2Zy8+", media_type: "image/svg+xml" }],
            }),
        );

        const result = await newClient().imageEdit("make it a vector");
        expect(result.contentType).toBe("image/svg+xml");
    });

    it("throws INVALID_RESPONSE / status 500 when the item has neither url nor b64_json", async () => {
        const client = newClient();

        fetchMock.mockResolvedValueOnce(makeResponse({ data: [{}] }));

        await expect(client.imageEdit("make it blue")).rejects.toMatchObject({
            message: "Unexpected response format from image edit",
            code: "INVALID_RESPONSE",
            status: 500,
        });
    });

    it("throws NO_IMAGE / status 500 when the response has no data items", async () => {
        const client = newClient();

        fetchMock.mockResolvedValueOnce(makeResponse({ data: [] }));

        await expect(client.imageEdit("make it blue")).rejects.toMatchObject({
            code: "NO_IMAGE",
            status: 500,
        });
    });

    it("throws NO_IMAGE / status 500 for imageGenerate when the response body is null", async () => {
        const client = newClient();

        fetchMock.mockResolvedValueOnce(makeResponse(null));

        await expect(client.imageGenerate("a cat")).rejects.toMatchObject({
            code: "NO_IMAGE",
            status: 500,
        });
    });

    it("throws NO_IMAGE / status 500 for imageEdit when the response body is null", async () => {
        const client = newClient();

        fetchMock.mockResolvedValueOnce(makeResponse(null));

        await expect(client.imageEdit("make it blue")).rejects.toMatchObject({
            code: "NO_IMAGE",
            status: 500,
        });
    });
});

describe("Pollinations model discovery", () => {
    it.each([
        [undefined, "https://example.test/models"],
        ["text", "https://example.test/text/models"],
        ["image", "https://example.test/image/models"],
        ["video", "https://example.test/video/models"],
        ["audio", "https://example.test/audio/models"],
        ["embeddings", "https://example.test/embeddings/models"],
    ] as const)("models(%s) fetches %s", async (kind, expectedUrl) => {
        const client = newClient();
        const models = [{ name: "test-model", title: "Test Model" }];
        fetchMock.mockResolvedValueOnce(makeResponse(models));

        await expect(client.models(kind)).resolves.toEqual(models);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(expectedUrl);
    });

    it.each([
        ["models", (client: Pollinations) => client.models()],
        ["accountBalance", (client: Pollinations) => client.accountBalance()],
    ])(
        "%s rejects a null response body with INVALID_RESPONSE",
        async (_name, run) => {
            const client = newClient();
            fetchMock.mockResolvedValueOnce(makeResponse(null));

            await expect(run(client)).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );

    it("getModels passes the kind through", async () => {
        configure({ apiKey: "sk_test", baseUrl: "https://example.test" });
        fetchMock.mockResolvedValueOnce(makeResponse([]));

        await getModels("video");
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://example.test/video/models",
        );
    });

    it("keeps an untyped kind or operation inside one path segment", async () => {
        const client = newClient();
        const value = "account/keys?" as never;
        fetchMock.mockResolvedValue(makeResponse([]));

        await client.models(value);
        await client.audioTransform(new File(["a"], "a.wav"), {
            operation: value,
        });
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            "https://example.test/account%2Fkeys%3F/models",
            "https://example.test/v1/audio/account%2Fkeys%3F",
        ]);
    });
});

describe("Pollinations.authorizeUrl", () => {
    it.each(["https://enter.example", "https://enter.example/"])(
        "builds one slash before authorize from %s",
        (authBaseUrl) => {
            const url = Pollinations.authorizeUrl({
                appKey: "pk_test",
                redirectUrl: "https://app.example/callback",
                authBaseUrl,
            });
            expect(url.startsWith("https://enter.example/authorize?")).toBe(
                true,
            );
        },
    );
});

describe("Pollinations.authorizeDevice", () => {
    const deviceCode = {
        device_code: "dev",
        user_code: "ABCD",
        verification_uri_complete: "https://example.test/device",
        expires_in: 60,
        interval: 5,
    };

    async function pollWith(...tokenResponses: Response[]) {
        vi.useFakeTimers();
        fetchMock.mockResolvedValueOnce(Response.json(deviceCode));
        for (const res of tokenResponses) fetchMock.mockResolvedValueOnce(res);
        const auth = await Pollinations.authorizeDevice();
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(5000 * tokenResponses.length);
        return result;
    }

    it.each([
        [
            new Response("Service Unavailable", { status: 503 }),
            503,
            "DEVICE_FLOW_ERROR",
        ],
        [
            Response.json({ error: "access_denied" }, { status: 400 }),
            400,
            "access_denied",
        ],
    ])("keeps the token endpoint status (%#)", async (res, status, code) => {
        await expect(pollWith(res)).rejects.toMatchObject({ status, code });
    });

    it("keeps polling while pending and returns the token", async () => {
        await expect(
            pollWith(
                Response.json(
                    { error: "authorization_pending" },
                    { status: 400 },
                ),
                Response.json({ access_token: "sk_device" }),
            ),
        ).resolves.toBe("sk_device");
    });

    it("honors authBaseUrl for device code and token requests", async () => {
        vi.useFakeTimers();
        fetchMock
            .mockResolvedValueOnce(Response.json(deviceCode))
            .mockResolvedValueOnce(
                Response.json({ access_token: "sk_device" }),
            );
        const auth = await Pollinations.authorizeDevice({
            authBaseUrl: "https://auth.example.test/",
        });
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(5000);
        await expect(result).resolves.toBe("sk_device");
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://auth.example.test/api/device/code",
        );
        expect(fetchMock.mock.calls[1]?.[0]).toBe(
            "https://auth.example.test/api/oauth/token",
        );
    });
});

describe("Pollinations.accountQuests", () => {
    it("fetches the quest catalog and returns it typed", async () => {
        const client = newClient();
        const questsResponse = {
            quests: [
                {
                    id: "quest-sdk-methods",
                    title: "Ship an SDK method",
                    description: "Add a new account method to the SDK",
                    category: "sdk",
                    state: "available",
                    status: "open",
                    rewardAmount: 5,
                    balanceBucket: "tier",
                    url: null,
                    reward: null,
                },
            ],
        };
        fetchMock.mockResolvedValueOnce(makeResponse(questsResponse));

        await expect(client.accountQuests()).resolves.toEqual(questsResponse);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://example.test/account/quests",
        );
    });
});

describe("Pollinations sites", () => {
    it("deploys inline files, lists and deletes sites", async () => {
        const client = newClient();
        const site = {
            name: "my-app",
            url: "https://my-app.pollinations.app",
            createdAt: "2026-10-22T00:00:00.000Z",
            publishedAt: "2026-10-22T00:00:00.000Z",
            blocked: false,
        };
        fetchMock
            .mockResolvedValueOnce(makeResponse(site))
            .mockResolvedValueOnce(makeResponse({ data: [site], limits: {} }))
            .mockResolvedValueOnce(makeResponse({ name: "my-app" }));
        const files = [{ file: "index.html", data: "<h1>Hi</h1>" }];

        await expect(client.deploySite("my-app", files)).resolves.toEqual(site);
        await expect(client.listSites()).resolves.toMatchObject({
            data: [site],
        });
        await client.deleteSite("my-app");

        const [deploy, list, remove] = fetchMock.mock.calls;
        expect(deploy?.[0]).toBe("https://example.test/account/sites/my-app");
        expect(deploy?.[1]).toMatchObject({
            method: "PUT",
            body: JSON.stringify({ files }),
        });
        expect(list?.[0]).toBe("https://example.test/account/sites");
        expect(remove?.[1]).toMatchObject({ method: "DELETE" });
    });

    it.each([null, [], "text", 42])(
        "rejects a non-object deploy site body: %j",
        async (payload) => {
            fetchMock.mockResolvedValue(makeResponse(payload));

            await expect(
                newClient().deploySite("my-app", [
                    { file: "index.html", data: "<h1>Hi</h1>" },
                ]),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );
});

describe("SDK delete response cleanup", () => {
    function trackedResponse() {
        let cancelled = false;
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('{"ok":true}'));
            },
            cancel() {
                cancelled = true;
            },
        });
        return {
            response: new Response(stream, {
                headers: { "content-type": "application/json" },
            }),
            wasCancelled: () => cancelled,
        };
    }

    it("cancels the body of a successful deleteSite response", async () => {
        const tracked = trackedResponse();
        fetchMock.mockResolvedValueOnce(tracked.response);

        await newClient().deleteSite("my-app");

        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
            method: "DELETE",
        });
        expect(tracked.wasCancelled()).toBe(true);
    });

    it("cancels the body of a successful revokeKey response", async () => {
        const tracked = trackedResponse();
        fetchMock.mockResolvedValueOnce(tracked.response);

        await newClient().revokeKey("key_abc");

        expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
            method: "DELETE",
        });
        expect(tracked.wasCancelled()).toBe(true);
    });
});

describe("usage CSV export", () => {
    const csv = "timestamp,model\n2026-10-08,openai\n";
    const csvResponse = () =>
        new Response(csv, { headers: { "content-type": "text/csv" } });

    it("returns usage history CSV as text", async () => {
        fetchMock.mockResolvedValueOnce(csvResponse());
        const text: string = await newClient().accountUsage({ format: "csv" });
        expect(text).toBe(csv);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://example.test/account/usage?format=csv",
        );
    });

    it("returns daily usage CSV as text", async () => {
        fetchMock.mockResolvedValueOnce(csvResponse());
        const text: string = await newClient().accountUsageDaily({
            format: "csv",
        });
        expect(text).toBe(csv);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://example.test/account/usage/daily?format=csv",
        );
    });

    it("returns current-key usage CSV as text", async () => {
        fetchMock.mockResolvedValueOnce(csvResponse());
        const text: string = await newClient().accountKeyUsage({
            format: "csv",
        });
        expect(text).toBe(csv);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://example.test/account/key/usage?format=csv",
        );
    });

    it("returns earnings CSV as text", async () => {
        fetchMock.mockResolvedValueOnce(csvResponse());
        const text: string = await newClient().accountEarnings({
            format: "csv",
        });
        expect(text).toBe(csv);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "https://example.test/account/earnings?format=csv",
        );
    });

    it("keeps JSON as the default for current-key usage and earnings", async () => {
        fetchMock
            .mockResolvedValueOnce(makeResponse({ usage: [], count: 0 }))
            .mockResolvedValueOnce(makeResponse({ daily: [], perEntity: [] }));

        const client = newClient();
        const usage = await client.accountKeyUsage({ days: 7 });
        const earnings = await client.accountEarnings({ days: 7 });

        expect(usage).toEqual({ usage: [], count: 0 });
        expect(earnings).toEqual({ daily: [], perEntity: [] });
        expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
            "https://example.test/account/key/usage?days=7",
        );
        expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
            "https://example.test/account/earnings?days=7",
        );
    });
});

describe("3D, model status and timestamped speech", () => {
    const alignment = {
        characters: ["H", "i", "\t", " ", "🌻", "!"],
        character_start_times_seconds: [0, 0.1, 0.2, 0.3, 0.4, 0.5],
        character_end_times_seconds: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
    };
    const speech = {
        audio_base64: "QUJD",
        alignment: {
            ...alignment,
            characters: ["h", "i", "\t", " ", "🌻", "!"],
        },
        normalized_alignment: alignment,
    };

    it.each(["model/gltf-binary", "application/octet-stream"])(
        "returns 3D bytes and the server MIME type (%s) without putting the key in URLs",
        async (contentType) => {
            fetchMock.mockResolvedValue(makeResponse(null, { contentType }));
            const result = await newClient().model3d("a chair / blue?", {
                model: "microsoft/trellis-2",
                referenceImage: [
                    "https://a.test/x?a=1&b=2",
                    "https://b.test/y",
                ],
                resolution: "low",
                seed: 0,
                safe: false,
            });
            const [url, init] = fetchMock.mock.calls[0];
            const parsed = new URL(url);
            expect(parsed.pathname).toBe("/3d/a%20chair%20%2F%20blue%3F");
            expect(Object.fromEntries(parsed.searchParams)).toEqual({
                model: "microsoft/trellis-2",
                image: "https://a.test/x?a=1&b=2|https://b.test/y",
                resolution: "low",
                seed: "0",
                safe: "false",
            });
            expect(init.headers.Authorization).toBe("Bearer sk_test");
            expect(result).toEqual({
                buffer: new ArrayBuffer(8),
                contentType,
                url,
            });
        },
    );

    it("returns the stored 3D enclosure instead of the generation URL", async () => {
        const storedUrl = "https://media.pollinations.ai/generated/model.glb";
        fetchMock.mockResolvedValue(
            makeResponse(null, {
                contentType: "model/gltf-binary",
                headers: { Link: `<${storedUrl}>; rel="enclosure"` },
            }),
        );

        const result = await newClient().model3d("a chair", {
            referenceImage: "https://example.com/chair.png",
        });

        expect(result.url).toBe(storedUrl);
        expect(result.buffer.byteLength).toBe(8);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("leaves 3D model defaults to the server and lists 3D models", async () => {
        fetchMock.mockResolvedValue(makeResponse([]));
        await newClient().model3d("chair");
        expect(fetchMock.mock.calls[0][0]).toBe(
            "https://example.test/3d/chair",
        );
        await newClient().models("3d");
        expect(fetchMock.mock.calls[1][0]).toBe(
            "https://example.test/3d/models",
        );
    });

    it.each([
        [{ timeout: 50 }, 50],
        [{ timeout: 50, videoTimeout: 20 }, 20],
    ] as const)(
        "uses the configured 3D timeout (%j)",
        async (config, timeout) => {
            vi.useFakeTimers();
            fetchMock.mockImplementation(
                (_url: string, init: RequestInit) =>
                    new Promise<Response>((_resolve, reject) => {
                        init.signal?.addEventListener("abort", () =>
                            reject(new DOMException("Aborted", "AbortError")),
                        );
                    }),
            );
            const client = new Pollinations({ apiKey: "test", ...config });
            const assertion = expect(
                client.model3d("test"),
            ).rejects.toMatchObject({ code: "TIMEOUT", status: 408 });
            await vi.advanceTimersByTimeAsync(timeout);
            await assertion;
        },
    );

    it("returns model status metadata and nullable metrics without reshaping them", async () => {
        const body = {
            meta: [],
            data: [{ model: "test", latency_p50_ms: null }],
            rows: 1,
        };
        fetchMock.mockResolvedValue(makeResponse(body));
        await expect(
            newClient().modelStatus({ traffic: "regular", minutes: 1 }),
        ).resolves.toEqual(body);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(
            "https://example.test/models/status?traffic=regular&minutes=1",
        );
        expect(init.headers.Authorization).toBe("Bearer sk_test");
        await newClient().modelStatus();
        expect(fetchMock.mock.calls[1][0]).toBe(
            "https://example.test/models/status",
        );
    });

    it("posts speech options and derives words from normalized character timings", async () => {
        fetchMock.mockResolvedValue(makeResponse(speech));
        const result = await newClient().audioSpeechWithTimestamps("hi 🌻!", {
            voice: "nova",
            model: "elevenlabs/eleven-v3",
            responseFormat: "pcm",
            seed: 0,
        });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(
            "https://example.test/v1/audio/speech/with-timestamps",
        );
        expect(init.method).toBe("POST");
        expect(init.headers).toEqual({
            Authorization: "Bearer sk_test",
            "Content-Type": "application/json",
        });
        expect(JSON.parse(init.body)).toEqual({
            input: "hi 🌻!",
            voice: "nova",
            model: "elevenlabs/eleven-v3",
            response_format: "pcm",
            seed: 0,
        });
        expect(result).toEqual({
            ...speech,
            words: [
                { word: "Hi", start: 0, end: 0.2 },
                { word: "🌻!", start: 0.4, end: 0.6 },
            ],
        });
    });

    it.each([
        null,
        { audio_base64: 123 },
        {
            ...speech,
            normalized_alignment: {
                ...alignment,
                character_end_times_seconds: [],
            },
        },
        {
            ...speech,
            normalized_alignment: {
                ...alignment,
                character_start_times_seconds: ["0", 0, 0, 0, 0, 0],
            },
        },
    ])("rejects malformed timestamp data (%j)", async (body) => {
        fetchMock.mockResolvedValue(makeResponse(body));
        await expect(
            newClient().audioSpeechWithTimestamps("hi"),
        ).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 502 });
    });

    it.each([null, undefined])(
        "preserves audio when normalized timings are %s",
        async (normalized_alignment) => {
            const body = {
                audio_base64: speech.audio_base64,
                alignment: null,
                normalized_alignment,
            };
            fetchMock.mockResolvedValue(makeResponse(body));
            await expect(
                newClient().audioSpeechWithTimestamps("hi"),
            ).resolves.toEqual({ ...body, words: [] });
        },
    );

    it("uses normalized timings even when original alignment is missing", async () => {
        fetchMock.mockResolvedValue(
            makeResponse({ ...speech, alignment: null }),
        );
        const result = await newClient().audioSpeechWithTimestamps("hi 🌻!");
        expect(result.words).toEqual([
            { word: "Hi", start: 0, end: 0.2 },
            { word: "🌻!", start: 0.4, end: 0.6 },
        ]);
        expect(result.audio_base64).toBe(speech.audio_base64);
        expect(result.alignment).toBeNull();
    });

    it.each(["model3d", "audioSpeechWithTimestamps"] as const)(
        "%s rejects empty input before fetching",
        async (method) => {
            await expect(newClient()[method]("")).rejects.toMatchObject({
                code: "INVALID_INPUT",
                status: 400,
            });
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it.each(["model3d", "modelStatus", "audioSpeechWithTimestamps"] as const)(
        "%s preserves API errors and rejects pre-aborted requests",
        async (method) => {
            fetchMock.mockResolvedValue(
                makeResponse(
                    { error: { message: "Try later", code: "UNAVAILABLE" } },
                    { ok: false, status: 503 },
                ),
            );
            const client = newClient();
            const run = (signal?: AbortSignal) =>
                method === "modelStatus"
                    ? client.modelStatus({ signal })
                    : client[method]("hi", { signal });
            await expect(run()).rejects.toMatchObject({
                status: 503,
                message: "Try later",
            });
            fetchMock.mockClear();
            const controller = new AbortController();
            controller.abort();
            await expect(run(controller.signal)).rejects.toMatchObject({
                code: "CANCELLED",
                status: 499,
            });
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );
});

describe("response body cancellation", () => {
    let server: Server;
    let baseUrl: string;
    let status: number;
    const bodyTimers = new Set<ReturnType<typeof setTimeout>>();

    beforeEach(async () => {
        status = 200;
        server = createServer((request, response) => {
            request.resume();
            response.writeHead(status, { "content-type": "application/json" });
            response.flushHeaders();
            const timer = setTimeout(() => {
                bodyTimers.delete(timer);
                response.end(
                    JSON.stringify({
                        choices: [],
                        error: { message: "failed" },
                    }),
                );
            }, 500);
            bodyTimers.add(timer);
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string")
            throw new Error("No server address");
        baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
        for (const timer of bodyTimers) clearTimeout(timer);
        bodyTimers.clear();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
        );
    });

    for (const method of [
        "chat",
        "image",
        "model3d",
        "modelStatus",
        "audioSpeechWithTimestamps",
    ] as const) {
        for (const responseStatus of [200, 503]) {
            for (const cancellation of ["abort", "timeout"] as const) {
                it(`${method} ${cancellation} after actual ${responseStatus} headers interrupts the body`, async () => {
                    status = responseStatus;
                    const controller = new AbortController();
                    const add = vi.spyOn(controller.signal, "addEventListener");
                    const remove = vi.spyOn(
                        controller.signal,
                        "removeEventListener",
                    );
                    let receivedHeaders = false;
                    fetchMock.mockImplementation(
                        async (...args: Parameters<typeof fetch>) => {
                            const response = await nativeFetch(...args);
                            receivedHeaders = true;
                            if (cancellation === "abort")
                                setTimeout(() => controller.abort(), 10);
                            return response;
                        },
                    );
                    const client = new Pollinations({
                        apiKey: "local-test",
                        baseUrl,
                        timeout: cancellation === "timeout" ? 200 : 2000,
                    });
                    const request =
                        method === "chat"
                            ? client.chat([{ role: "user", content: "test" }], {
                                  signal: controller.signal,
                              })
                            : method === "modelStatus"
                              ? client.modelStatus({
                                    signal: controller.signal,
                                })
                              : client[method]("test", {
                                    signal: controller.signal,
                                });
                    await expect(request).rejects.toMatchObject({
                        code:
                            cancellation === "abort" ? "CANCELLED" : "TIMEOUT",
                        status: cancellation === "abort" ? 499 : 408,
                    });
                    expect(receivedHeaders).toBe(true);
                    expect(remove).toHaveBeenCalledWith(
                        "abort",
                        add.mock.calls[0][1],
                    );
                });
            }
        }
    }
});

describe("async media jobs", () => {
    const id = "b".repeat(64);

    it.each(["image", "video", "audio", "model3d"] as const)(
        "rejects a non-string %s input the same way for sync and async methods",
        async (kind) => {
            fetchMock.mockResolvedValue(makeResponse(null, { kind: "binary" }));
            const client = newClient();
            // JavaScript callers do not have TypeScript's input type check.
            const invalid = 42 as unknown as string;

            await expect(client[kind](invalid)).rejects.toMatchObject({
                code: "INVALID_INPUT",
                status: 400,
            });
            await expect(client[`${kind}Async`](invalid)).rejects.toMatchObject(
                {
                    code: "INVALID_INPUT",
                    status: 400,
                },
            );
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("uses identical URLs for synchronous and asynchronous media generation", async () => {
        fetchMock.mockResolvedValue(makeResponse(null, { kind: "binary" }));
        const client = newClient();
        const input = "spaces, & slash /";
        const ref = [
            "https://example.test/a.png",
            "https://example.test/b.png",
        ];
        const calls = [
            () => client.image(input, { seed: 0, safe: false }),
            () => client.imageAsync(input, { seed: 0, safe: false }),
            () =>
                client.video(input, {
                    duration: 4,
                    referenceImage: ref,
                    audio: false,
                }),
            () =>
                client.videoAsync(input, {
                    duration: 4,
                    referenceImage: ref,
                    audio: false,
                }),
            () => client.audio(input, { voice: "nova", duration: 30, seed: 0 }),
            () =>
                client.audioAsync(input, {
                    voice: "nova",
                    duration: 30,
                    seed: 0,
                }),
            () =>
                client.model3d(input, {
                    referenceImage: ref,
                    resolution: "low",
                    seed: 0,
                }),
            () =>
                client.model3dAsync(input, {
                    referenceImage: ref,
                    resolution: "low",
                    seed: 0,
                }),
        ];
        for (const call of calls) await call();
        const requests = fetchMock.mock.calls;
        expect(requests).toHaveLength(8);
        for (let i = 0; i < requests.length; i += 2) {
            expect(requests[i + 1][0]).toBe(requests[i][0]);
        }
        expect(new URL(requests[2][0]).searchParams.get("audio")).toBe("false");
        expect(new URL(requests[4][0]).searchParams.get("seed")).toBe("0");
        expect(new URL(requests[6][0]).searchParams.get("image")).toBe(
            ref.join("|"),
        );
    });

    it("submits all four media kinds with Prefer and no credential in the URL", async () => {
        fetchMock.mockResolvedValue(
            makeResponse(
                {
                    id,
                    status: "pending",
                    status_url: `https://example.test/v1/jobs/${id}`,
                },
                { status: 202 },
            ),
        );
        const client = newClient();
        for (const submit of [
            () => client.imageAsync("an owl", { seed: 1 }),
            () => client.videoAsync("an owl flies", { duration: 4 }),
            () => client.audioAsync("hello", { voice: "nova" }),
            () => client.model3dAsync("an owl sculpture", { seed: 2 }),
        ]) {
            expect(await submit()).toMatchObject({ id, status: "pending" });
        }
        expect(fetchMock).toHaveBeenCalledTimes(4);
        for (const [url, init] of fetchMock.mock.calls) {
            expect(new URL(url as string).searchParams.has("key")).toBe(false);
            expect((init as RequestInit).headers).toMatchObject({
                Authorization: "Bearer sk_test",
                Prefer: "respond-async",
            });
        }
    });

    it("reads status and binary result, handling an immediate cache hit", async () => {
        fetchMock
            .mockResolvedValueOnce(
                makeResponse({
                    id,
                    status: "succeeded",
                    created_at: 1,
                    result_url: `https://example.test/v1/jobs/${id}/result`,
                }),
            )
            .mockResolvedValueOnce(
                makeResponse(null, {
                    contentType: "image/png",
                    kind: "binary",
                }),
            )
            .mockResolvedValueOnce(
                makeResponse(null, {
                    contentType: "image/png",
                    kind: "binary",
                }),
            );
        const client = newClient();
        expect((await client.job(id)).status).toBe("succeeded");
        const result = await client.jobResult(id);
        expect(result.contentType).toBe("image/png");
        expect(result.buffer.byteLength).toBe(8);
        expect(await client.imageAsync("cached owl")).toMatchObject({
            status: "succeeded",
            result: { contentType: "image/png" },
        });
        await expect(client.job("../other-account")).rejects.toMatchObject({
            code: "INVALID_INPUT",
            status: 400,
        });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it.each([
        ["image", 50, (client: Pollinations) => client.imageAsync("test")],
        ["video", 40, (client: Pollinations) => client.videoAsync("test")],
        ["audio", 20, (client: Pollinations) => client.audioAsync("test")],
        ["model3d", 40, (client: Pollinations) => client.model3dAsync("test")],
    ] as const)(
        "uses the media-specific timeout for async %s",
        async (_kind, timeout, call) => {
            vi.useFakeTimers();
            fetchMock.mockImplementation(
                (_url: string, init: RequestInit) =>
                    new Promise<Response>((_resolve, reject) => {
                        init.signal?.addEventListener("abort", () =>
                            reject(new DOMException("Aborted", "AbortError")),
                        );
                    }),
            );
            const client = new Pollinations({
                apiKey: "test",
                baseUrl: "https://example.test",
                textTimeout: 20,
                imageTimeout: 50,
                videoTimeout: 40,
            });
            let settled = false;
            const result = call(client).catch((err) => {
                settled = true;
                return err;
            });
            await vi.advanceTimersByTimeAsync(timeout - 1);
            expect(settled).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            await expect(result).resolves.toMatchObject({
                code: "TIMEOUT",
                status: 408,
            });
        },
    );
});

describe("stored media URL response cleanup", () => {
    const cases = (["imageUrl", "videoUrl"] as const).flatMap((method) =>
        [true, false].flatMap((hasLink) =>
            [true, false].map((rejectCleanup) => ({
                method,
                hasLink,
                rejectCleanup,
            })),
        ),
    );
    it.each(cases)(
        "$method skips media bytes (link: $hasLink, failed cleanup: $rejectCleanup)",
        async ({ method, hasLink, rejectCleanup }) => {
            const url = "https://media.example/asset";
            const cancel = vi.fn(async () => {
                if (rejectCleanup) throw new Error("failed cleanup");
            });
            const response = new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(Uint8Array.of(1));
                    },
                    cancel,
                }),
                {
                    headers: hasLink
                        ? { link: `<${url}>; rel="enclosure"` }
                        : {},
                },
            );
            const read = vi
                .spyOn(response, "arrayBuffer")
                .mockResolvedValue(new ArrayBuffer(1));
            fetchMock.mockResolvedValueOnce(response);
            const result = newClient()[method]("test");
            if (hasLink) {
                await expect(result).resolves.toBe(url);
            } else {
                await expect(result).rejects.toMatchObject({
                    code:
                        method === "imageUrl" ? "NO_IMAGE_URL" : "NO_VIDEO_URL",
                    message: `${method === "imageUrl" ? "Image" : "Video"} response did not include a stored media URL (rel="enclosure" Link header)`,
                });
            }
            expect(fetchMock).toHaveBeenCalledOnce();
            expect(read).not.toHaveBeenCalled();
            expect(cancel).toHaveBeenCalledOnce();
        },
    );
});

describe("stored image URL", () => {
    it("returns the enclosure URL from imageUrl", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse("", {
                contentType: "image/jpeg",
                headers: {
                    link: '<https://media.pollinations.ai/example.jpg>; rel="enclosure"',
                },
            }),
        );
        await expect(newClient().imageUrl("A sunflower")).resolves.toBe(
            "https://media.pollinations.ai/example.jpg",
        );
    });

    it("throws NO_IMAGE_URL when the response has no enclosure URL", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse("", { contentType: "image/jpeg" }),
        );
        await expect(newClient().imageUrl("A sunflower")).rejects.toMatchObject(
            { code: "NO_IMAGE_URL" },
        );
    });
});

describe("usage API key fields", () => {
    it("keeps legacy usage records assignable without key metadata", () => {
        expectTypeOf<
            Omit<UsageRecord, "api_key_id">
        >().toMatchTypeOf<UsageRecord>();
        expectTypeOf<
            Omit<DailyUsageRecord, "api_key_id" | "api_key">
        >().toMatchTypeOf<DailyUsageRecord>();
    });

    it("exposes the key id on detailed usage records", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse({ usage: [{ api_key_id: "key_42" }], count: 1 }),
        );

        const { usage } = await newClient().accountUsage();
        expect(usage[0].api_key_id).toBe("key_42");
    });

    it("exposes the key id and nullable name on daily usage buckets", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse({
                usage: [{ api_key_id: "key_42", api_key: null }],
                count: 1,
            }),
        );

        const { usage } = await newClient().accountUsageDaily();
        expect(usage[0].api_key_id).toBe("key_42");
        expect(usage[0].api_key).toBeNull();
        expectTypeOf(usage[0].api_key_id).toEqualTypeOf<string | undefined>();
        expectTypeOf(usage[0].api_key).toEqualTypeOf<
            string | null | undefined
        >();
    });
});

describe("usage pagination", () => {
    it("forwards before_event_id with before", async () => {
        fetchMock.mockResolvedValue(makeResponse({ usage: [], count: 0 }));
        const cursor = {
            before: "2026-10-27 10:00:00",
            before_event_id: "evt_42",
        };
        await newClient().accountUsage(cursor);
        await newClient().accountKeyUsage(cursor);
        for (const [path, call] of [
            ["/account/usage", fetchMock.mock.calls[0]],
            ["/account/key/usage", fetchMock.mock.calls[1]],
        ] as const) {
            const url = new URL(call?.[0] as string);
            expect(url.pathname).toBe(path);
            expect(url.searchParams.get("before")).toBe(cursor.before);
            expect(url.searchParams.get("before_event_id")).toBe("evt_42");
        }
    });
});

describe("device login cancellation", () => {
    it("aborts the pending token request and rejects instead of returning a token", async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        let finishToken: (res: Response) => void = () => {};
        fetchMock
            .mockResolvedValueOnce(
                Response.json({
                    device_code: "dev",
                    user_code: "ABCD",
                    verification_uri_complete: "https://example.test/device",
                    expires_in: 60,
                    interval: 5,
                }),
            )
            .mockImplementationOnce(
                () =>
                    new Promise<Response>((resolve) => (finishToken = resolve)),
            );
        const auth = await Pollinations.authorizeDevice({
            signal: controller.signal,
        });
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(5000);
        const requestSignal = (fetchMock.mock.calls[1][1] as RequestInit)
            .signal;
        expect(requestSignal?.aborted).toBe(false);
        controller.abort();
        expect(requestSignal?.aborted).toBe(true);
        finishToken(Response.json({ access_token: "sk_device" }));
        await expect(result).rejects.toMatchObject({ code: "CANCELLED" });
    });
});

describe("refusal-only completions", () => {
    const refusal = "I cannot help with that request.";

    it("returns the refusal from text()", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse({
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: null, refusal },
                        finish_reason: "stop",
                    },
                ],
            }),
        );
        await expect(newClient().text("hello")).resolves.toBe(refusal);
    });

    it("yields refusal deltas from textStream()", async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse(
                `data: ${JSON.stringify({ choices: [{ delta: { refusal } }] })}\n\ndata: [DONE]\n\n`,
                { kind: "stream", contentType: "text/event-stream" },
            ),
        );
        const chunks: string[] = [];
        for await (const chunk of newClient().textStream("hello"))
            chunks.push(chunk);
        expect(chunks).toEqual([refusal]);
    });

    it("returns the refusal as text from chat() and raw generateText()", async () => {
        configure({ apiKey: "sk_test", baseUrl: "https://example.test" });
        fetchMock.mockImplementation(async () =>
            makeResponse({
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: null, refusal },
                        finish_reason: "stop",
                    },
                ],
            }),
        );
        const response = await chat([{ role: "user", content: "hello" }]);
        expect(response.text).toBe(refusal);
        const raw = await generateText("hello", { raw: true });
        expect(typeof raw === "string" ? raw : raw.text).toBe(refusal);
    });
});

describe("buffered chat completions", () => {
    it("chat() preserves provider-specific, null and omitted finish reasons", async () => {
        const message = { role: "assistant", content: "hello" };
        const choices = [
            { index: 0, message, finish_reason: "max_tokens" },
            { index: 1, message, finish_reason: null },
            { index: 2, message },
        ];
        fetchMock.mockResolvedValueOnce(makeResponse({ choices }));
        const response = await newClient().chat([
            { role: "user", content: "hi" },
        ]);
        expect(response.choices).toStrictEqual(choices);
        expectTypeOf(response.choices[0].finish_reason).toEqualTypeOf<
            string | null | undefined
        >();
    });

    it("rejects partial completions with finish_reason=error", async () => {
        fetchMock.mockResolvedValue(
            makeResponse({
                choices: [
                    {
                        message: {
                            role: "assistant",
                            content: "Partial answer",
                        },
                        finish_reason: "error",
                    },
                ],
            }),
        );
        const client = newClient();
        await expect(client.text("Write a report")).rejects.toMatchObject({
            code: "STREAM_ERROR",
            status: 502,
        });
        await expect(
            client.chat([{ role: "user", content: "Write a report" }]),
        ).rejects.toMatchObject({ code: "STREAM_ERROR", status: 502 });
    });

    it.each([null, [], "text", 42])(
        "rejects a non-object chat completion body: %j",
        async (payload) => {
            fetchMock.mockResolvedValue(makeResponse(payload));
            const client = newClient();
            await expect(
                client.chat([{ role: "user", content: "Write a report" }]),
            ).rejects.toMatchObject({
                code: "INVALID_RESPONSE",
                status: 502,
            });
        },
    );
});

describe("device polling deadline", () => {
    const deviceCode = (expires_in = 60) =>
        Response.json({
            device_code: "dev",
            user_code: "ABCD",
            verification_uri_complete: "https://example.test/device",
            expires_in,
            interval: 5,
        });

    it("rejects a null device code response as an invalid response", async () => {
        fetchMock.mockResolvedValueOnce(makeResponse(null));

        await expect(Pollinations.authorizeDevice()).rejects.toMatchObject({
            code: "DEVICE_FLOW_INVALID_RESPONSE",
            status: 502,
        });
    });

    it("does not poll when the code expires during the first interval", async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValueOnce(deviceCode(2));
        fetchMock.mockResolvedValueOnce(
            Response.json({ access_token: "sk_late" }),
        );
        const auth = await Pollinations.authorizeDevice();
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(5000);
        await expect(result).rejects.toMatchObject({ code: "EXPIRED_TOKEN" });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("cancels immediately while waiting for the first poll", async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(deviceCode());
        const auth = await Pollinations.authorizeDevice({
            signal: controller.signal,
        });
        let failure: unknown;
        const result = auth.poll().catch((error) => {
            failure = error;
        });
        await vi.advanceTimersByTimeAsync(1000);
        controller.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(failure).toMatchObject({ code: "CANCELLED", status: 499 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await result;
    });

    it("bounds a stalled token request by the SDK transport timeout", async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValueOnce(deviceCode(8));
        let requestSignal: AbortSignal | null | undefined;
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => {
            requestSignal = init.signal;
            return new Promise<Response>((_resolve, reject) => {
                requestSignal?.addEventListener(
                    "abort",
                    () => reject(requestSignal?.reason),
                    { once: true },
                );
            });
        });
        const auth = await Pollinations.authorizeDevice();
        let failure: unknown;
        const result = auth.poll().catch((error) => {
            failure = error;
        });
        await vi.advanceTimersByTimeAsync(5000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(3000);
        expect(requestSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(297000);
        expect(requestSignal?.aborted).toBe(true);
        expect(failure).toMatchObject({ code: "EXPIRED_TOKEN" });
        await result;
    });

    it("does not poll after slow_down extends the interval past expiry", async () => {
        vi.useFakeTimers();
        fetchMock
            .mockResolvedValueOnce(deviceCode(12))
            .mockResolvedValueOnce(
                Response.json({ error: "slow_down" }, { status: 400 }),
            );
        const auth = await Pollinations.authorizeDevice();
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(12000);
        await expect(result).rejects.toMatchObject({ code: "EXPIRED_TOKEN" });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps the transport timeout active while reading the token body", async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValueOnce(deviceCode(8));
        let requestSignal: AbortSignal | null | undefined;
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => {
            requestSignal = init.signal;
            return Promise.resolve(
                new Response(
                    new ReadableStream({
                        start(controller) {
                            requestSignal?.addEventListener(
                                "abort",
                                () => controller.error(requestSignal?.reason),
                                { once: true },
                            );
                        },
                    }),
                ),
            );
        });
        const auth = await Pollinations.authorizeDevice();
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(8000);
        expect(requestSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(297000);
        expect(requestSignal?.aborted).toBe(true);
        await expect(result).rejects.toMatchObject({ code: "EXPIRED_TOKEN" });
    });

    it.each([2999, 3000, 3001])(
        "keeps an approved token when the in-flight poll takes %i ms",
        async (delay) => {
            vi.useFakeTimers();
            fetchMock.mockResolvedValueOnce(deviceCode(8));
            fetchMock.mockImplementationOnce(
                () =>
                    new Promise<Response>((resolve) => {
                        setTimeout(
                            () =>
                                resolve(
                                    Response.json({
                                        access_token: "sk_device",
                                    }),
                                ),
                            delay,
                        );
                    }),
            );
            const auth = await Pollinations.authorizeDevice();
            const result = auth.poll();
            result.catch(() => {});
            await vi.advanceTimersByTimeAsync(5000 + delay);
            await expect(result).resolves.toBe("sk_device");
            expect(fetchMock).toHaveBeenCalledTimes(2);
        },
    );

    it("does not retry a pending response received after expiry", async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValueOnce(deviceCode(8));
        fetchMock.mockImplementationOnce(
            () =>
                new Promise<Response>((resolve) => {
                    setTimeout(
                        () =>
                            resolve(
                                Response.json(
                                    { error: "authorization_pending" },
                                    { status: 400 },
                                ),
                            ),
                        3001,
                    );
                }),
        );
        const auth = await Pollinations.authorizeDevice();
        const result = auth.poll();
        result.catch(() => {});
        await vi.advanceTimersByTimeAsync(8001);
        await expect(result).rejects.toMatchObject({ code: "EXPIRED_TOKEN" });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("rejects a pre-cancelled poll without sending a token request", async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(deviceCode());
        const auth = await Pollinations.authorizeDevice({
            signal: controller.signal,
        });
        controller.abort();
        await expect(auth.poll()).rejects.toMatchObject({ code: "CANCELLED" });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

it("forwards the video reference on synchronous and asynchronous audio GETs", async () => {
    const client = newClient();
    const referenceVideo = "https://example.test/video.mp4?version=2";
    const options = { model: "sonilo/sonilo-1.1-sfx", referenceVideo };
    fetchMock.mockResolvedValueOnce(
        makeResponse(null, { contentType: "audio/mpeg" }),
    );
    fetchMock.mockResolvedValueOnce(
        Response.json(
            {
                id: "a".repeat(64),
                status: "pending",
                status_url: "https://example.test/v1/jobs/" + "a".repeat(64),
            },
            { status: 202 },
        ),
    );
    await client.audio("footsteps", options);
    await client.audioAsync("footsteps", options);
    for (const [url] of fetchMock.mock.calls) {
        expect(new URL(url).searchParams.get("reference_video")).toBe(
            referenceVideo,
        );
    }
});

describe("reasoning budget warnings", () => {
    const usage = {
        prompt_tokens: 2,
        completion_tokens: 16,
        total_tokens: 18,
        completion_tokens_details: { reasoning_tokens: 16 },
    };
    const messages = [{ role: "user" as const, content: "test" }];
    const options = { model: "deepseek", maxTokens: 16 };
    const answer = {
        model: "DeepSeek-V4.1-Flash-1017",
        choices: [
            {
                index: 0,
                message: { content: null, reasoning_content: "private" },
                finish_reason: "length",
            },
        ],
        usage,
    };

    it("preserves replies, sends no retries and warns once per client by default", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        fetchMock.mockImplementation(async () => Response.json(answer));
        const client = newClient();
        expect(await client.chat(messages, options)).toEqual(answer);
        await client.chat(messages, options);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("maxTokens"));
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty(
            "reasoning_effort",
        );
    });
    it.each([
        { delta: { reasoning_content: "private" }, done: true, expected: 1 },
        { delta: { reasoning_content: "private" }, done: false, expected: 0 },
        { delta: { content: "answer" }, done: true, expected: 0 },
        { delta: { tool_calls: [{ index: 0 }] }, done: true, expected: 0 },
        { delta: { refusal: "no" }, done: true, expected: 0 },
    ])(
        "waits for terminal usage and DONE ($delta, $done)",
        async ({ delta, done, expected }) => {
            const onWarning = vi.fn();
            const client = new Pollinations({ apiKey: "sk_test", onWarning });
            const events = [
                { choices: [{ index: 0, delta, finish_reason: null }] },
                { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
                { choices: [], usage },
            ];
            const packets = events.map((chunk) => JSON.stringify(chunk));
            if (done) packets.push("[DONE]");
            const wire = packets.map((data) => `data: ${data}\n\n`).join("");
            fetchMock.mockResolvedValue(new Response(wire));
            const received = [];
            for await (const chunk of client.chatStream(messages, {
                ...options,
                model: "deepseek/deepseek-v4.1-flash",
            })) {
                expect(onWarning).not.toHaveBeenCalled();
                received.push(chunk);
            }
            expect(received).toEqual(events);
            expect(onWarning).toHaveBeenCalledTimes(expected);
            if (expected)
                expect(onWarning).toHaveBeenCalledWith({
                    code: "reasoning_exhausted",
                    message: expect.not.stringContaining("private"),
                    reasoningTokens: 16,
                });
        },
    );
    it.each([
        { reasoning: 14, maxTokens: 16, expected: 1 },
        { reasoning: 14, maxTokens: undefined, expected: 1 },
        { reasoning: 14, maxTokens: 14, expected: 0 },
        { reasoning: 0, maxTokens: 16, expected: 0 },
        { reasoning: 17, maxTokens: 16, expected: 0 },
    ])(
        "checks total output for an empty answer with $reasoning reasoning tokens and limit $maxTokens",
        async ({ reasoning, maxTokens, expected }) => {
            const onWarning = vi.fn();
            const client = new Pollinations({ apiKey: "sk_test", onWarning });
            const completion = {
                ...answer,
                choices: [{ ...answer.choices[0], message: { content: "  " } }],
                usage: {
                    ...usage,
                    completion_tokens_details: { reasoning_tokens: reasoning },
                },
            };
            fetchMock.mockResolvedValueOnce(Response.json(completion));
            expect(
                await client.chat(messages, { model: "other", maxTokens }),
            ).toEqual(completion);
            expect(onWarning).toHaveBeenCalledTimes(expected);
            if (expected)
                expect(onWarning).toHaveBeenCalledWith(
                    expect.objectContaining({ reasoningTokens: reasoning }),
                );
        },
    );
    it("keeps an observer failure out of the request and ignores unrelated or ambiguous completions", async () => {
        const onWarning = vi.fn(() => {
            throw new Error("observer");
        });
        const client = new Pollinations({ apiKey: "sk_test", onWarning });
        fetchMock.mockImplementation(async () => Response.json(answer));
        fetchMock.mockResolvedValueOnce(
            Response.json({
                ...answer,
                choices: [{ ...answer.choices[0], finish_reason: "stop" }],
            }),
        );
        await client.chat(messages, { model: "other" });
        await client.chat(messages, { ...options, maxTokens: 100 });
        await client.chat(messages, { ...options, reasoningEffort: "none" });
        expect(onWarning).not.toHaveBeenCalled();
        expect(
            await client.chat(messages, { ...options, model: "new-alias" }),
        ).toEqual(answer);
        expect(onWarning).toHaveBeenCalledTimes(1);
        expect(onWarning).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining('reasoningEffort: "none"'),
            }),
        );
    });
});
