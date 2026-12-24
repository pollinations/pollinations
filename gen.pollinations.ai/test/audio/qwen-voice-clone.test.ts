import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { calculatePrice } from "@shared/registry/registry.ts";
import { test as workerTest } from "@shared/test/fixtures/index.ts";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../../src/index.ts";
import { generateQwenTts } from "../../src/routes/audio.ts";
import {
    deleteLeftoverVoices,
    withClonedVoice,
} from "../../src/routes/qwen-voice-clone.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";

const FLASH = "qwen/qwen-audio-3.1-tts-flash";
const PLUS = "qwen/qwen-audio-3.1-tts-plus";
const VOICE_ID = "qwen-audio-tmp-secret-voice-id";
const CLIP_URL = "https://media.pollinations.ai/0123456789abcdef";
const AUDIO_URL = "https://dashscope.test/audio";
const USAGE = { input_tokens: 9, output_tokens: 37, characters: 44 };
const CLIP = new File([new Uint8Array([1, 2, 3])], "a.wav", {
    type: "audio/wav",
});

afterEach(() => vi.restoreAllMocks());

type Body = { model: string; input: Record<string, unknown> };

/** Answers like Alibaba and records each call in order. */
function mockAlibaba(
    overrides: Record<string, (body: Body) => Response> = {},
): { steps: string[]; bodies: Record<string, Body> } {
    const steps: string[] = [];
    const bodies: Record<string, Body> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const { url } = request;
        if (url === CLIP_URL)
            return new Response(new Uint8Array([1, 2, 3]), {
                headers: { "Content-Type": "audio/wav" },
            });
        if (url === AUDIO_URL) {
            steps.push("download");
            return (
                overrides.download?.({} as Body) ??
                new Response(new Uint8Array([4, 5, 6]))
            );
        }
        if (url.startsWith("https://dashscope-intl.aliyuncs.com/")) {
            const body = (await request.json()) as Body;
            const step = (body.input.action as string) ?? "speak";
            steps.push(step);
            bodies[step] = body;
            if (overrides[step]) return overrides[step](body);
            if (step === "speak")
                return Response.json({
                    output: { audio: { url: AUDIO_URL } },
                    usage: USAGE,
                });
            return Response.json({
                output: { voice_id: VOICE_ID, status: "OK" },
            });
        }
        if (
            url.startsWith("https://api.europe-west2.gcp.tinybird.co/") ||
            url.startsWith("http://localhost:7181/")
        )
            return Response.json({ data: [] });
        throw new Error(`Unexpected fetch: ${url}`);
    });
    return { steps, bodies };
}

async function speech(key: string, body: Record<string, unknown>) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/audio/speech", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        }),
        withInlineGenerationCoordinator({
            ...env,
            DASHSCOPE_API_KEY: "test-dashscope-key",
        } as unknown as CloudflareBindings),
        ctx,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    await waitOnExecutionContext(ctx);
    return { response, bytes, text: new TextDecoder().decode(bytes) };
}

workerTest.for([
    [FLASH, { promptTextTokens: 9, completionAudioTokens: 37 }],
    [PLUS, { completionAudioTokens: 44 }],
] as const)(
    "%s clones a voice, speaks, deletes it and bills reported usage",
    async ([model, usage], { paidApiKey }) => {
        const logs: unknown[][] = [];
        for (const level of ["debug", "info", "log", "warn", "error"] as const)
            vi.spyOn(console, level).mockImplementation((...args) => {
                logs.push(args);
            });
        const { steps, bodies } = mockAlibaba();
        const { response, bytes } = await speech(paidApiKey, {
            model,
            input: `Hello clone ${model}`,
            reference_audio: CLIP_URL,
            response_format: "opus",
            instructions: "speak softly",
        });

        expect(response.status).toBe(200);
        expect(bytes).toEqual(new Uint8Array([4, 5, 6]));
        expect(steps).toEqual([
            "create_voice",
            "query_voice",
            "speak",
            "download",
            "delete_voice",
        ]);
        expect(bodies.create_voice.input).toMatchObject({
            target_model: model.replace("qwen/", ""),
            audio: "data:audio/wav;base64,AQID",
        });
        expect(bodies.speak.input).toEqual({
            text: `Hello clone ${model}`,
            voice: VOICE_ID,
            instruction: "speak softly",
            format: "opus",
            sample_rate: 24000,
        });
        expect(bodies.delete_voice.input.voice_id).toBe(VOICE_ID);
        expect(response.headers.get("content-type")).toBe("audio/ogg");
        expect(response.headers.get("x-tts-voice")).toBe("reference_audio");
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            String(usage.completionAudioTokens),
        );
        expect(
            Number(response.headers.get("x-usage-prompt-text-tokens") ?? 0),
        ).toBe("promptTextTokens" in usage ? usage.promptTextTokens : 0);
        expect(JSON.stringify([...response.headers, logs])).not.toContain(
            VOICE_ID,
        );
    },
);

it("prices Flash per token and Plus per character", () => {
    expect(
        calculatePrice(FLASH, {
            promptTextTokens: 1_000_000,
            completionAudioTokens: 1_000_000,
        }).totalPrice,
    ).toBeCloseTo(2.1, 10);
    expect(
        calculatePrice(PLUS, { completionAudioTokens: 10_000 }).totalPrice,
    ).toBeCloseTo(0.3, 10);
});

workerTest(
    "deletes the voice and hides its ID when speaking fails",
    async ({ paidApiKey }) => {
        const { steps } = mockAlibaba({
            speak: () =>
                Response.json(
                    { code: "InvalidParameter", message: `bad ${VOICE_ID}` },
                    { status: 400 },
                ),
        });
        const { response, text } = await speech(paidApiKey, {
            model: FLASH,
            input: "Hello failing clone",
            reference_audio: CLIP_URL,
        });
        expect(response.ok).toBe(false);
        expect(text).not.toContain(VOICE_ID);
        expect(steps.at(-1)).toBe("delete_voice");
    },
);

it.each([
    ["missing URL", { speak: () => Response.json({ usage: USAGE }) }],
    ["refused download", { download: () => new Response("", { status: 403 }) }],
    [
        "broken download",
        {
            download: () =>
                new Response(
                    new ReadableStream({
                        start: (controller) =>
                            controller.error(new Error("connection lost")),
                    }),
                ),
        },
    ],
])(
    "bills reported usage and deletes the voice after a %s",
    async (_, overrides) => {
        const { steps } = mockAlibaba(overrides);
        await expect(
            generateQwenTts({
                modelName: PLUS,
                text: "Hello",
                voice: "alloy",
                responseFormat: "mp3",
                referenceAudio: CLIP,
                apiKey: "test",
                log: { info: vi.fn() } as never,
            }),
        ).rejects.toMatchObject({
            billedUsage: { completionAudioTokens: USAGE.characters },
        });
        expect(steps.at(-1)).toBe("delete_voice");
    },
);

it.each([
    ["reads short speech into memory", 1024, true],
    ["streams very long speech", 100 * 1024 * 1024, false],
])("%s", async (_, bytes, buffered) => {
    const download = new Response(new Uint8Array([4, 5, 6]), {
        headers: { "Content-Length": String(bytes) },
    });
    const arrayBuffer = vi.spyOn(download, "arrayBuffer");
    mockAlibaba({ download: () => download });
    const response = await generateQwenTts({
        modelName: PLUS,
        text: "Hello",
        voice: "alloy",
        responseFormat: "wav",
        apiKey: "test",
        log: { info: vi.fn() } as never,
    });
    expect(arrayBuffer).toHaveBeenCalledTimes(buffered ? 1 : 0);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
        new Uint8Array([4, 5, 6]),
    );
});

it("waits out rate limits instead of losing the cloned voice", async () => {
    const calls: Record<string, number> = {};
    const limitedOnce = (step: string, response: () => Response) => () => {
        calls[step] = (calls[step] ?? 0) + 1;
        return calls[step] === 1
            ? new Response("busy", { status: 429 })
            : response();
    };
    const { steps } = mockAlibaba({
        query_voice: limitedOnce("query", () =>
            Response.json({ output: { status: "OK" } }),
        ),
        speak: limitedOnce("speak", () =>
            Response.json({
                output: { audio: { url: AUDIO_URL } },
                usage: USAGE,
            }),
        ),
    });
    const response = await generateQwenTts({
        modelName: PLUS,
        text: "Hello",
        voice: "alloy",
        responseFormat: "mp3",
        referenceAudio: CLIP,
        apiKey: "test",
        log: { info: vi.fn() } as never,
    });
    expect(response.status).toBe(200);
    expect(steps.filter((step) => step === "create_voice")).toHaveLength(1);
    expect(calls).toEqual({ query: 2, speak: 2 });
    expect(steps.at(-1)).toBe("delete_voice");
}, 15_000);

it("keeps the clip out of provider errors", async () => {
    mockAlibaba({
        create_voice: ({ input }) =>
            new Response(`bad ${input.audio}`, { status: 400 }),
    });
    const error = await withClonedVoice(
        {
            targetModel: "qwen-audio-3.1-tts-flash",
            clip: CLIP,
            apiKey: "test",
            log: {} as never,
        },
        vi.fn<() => Promise<never>>(),
    ).catch((caught) => caught);
    expect(error.status).toBe(400);
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain(
        "AQID",
    );
});

workerTest(
    "uses preset voices without cloning and rejects unsupported options",
    async ({ paidApiKey }) => {
        const { steps, bodies } = mockAlibaba();
        const ok = await speech(paidApiKey, {
            model: PLUS,
            input: "Hello preset",
            voice: "echo",
        });
        expect(ok.response.status).toBe(200);
        expect(ok.response.headers.get("content-type")).toBe("audio/mpeg");
        expect(ok.response.headers.get("x-tts-voice")).toBe("xunanchuan_v3.1");
        expect(bodies.speak.input.format).toBe("mp3");
        expect(steps).toEqual(["speak", "download"]);

        for (const options of [
            { voice: "nobody" },
            { response_format: "flac" },
        ]) {
            const { response } = await speech(paidApiKey, {
                model: PLUS,
                input: "Hello invalid",
                ...options,
            });
            expect(response.status).toBe(400);
        }
        expect(steps).toHaveLength(2);
    },
);

it("retries a failed delete, and rejects clips the provider refuses", async () => {
    let deletes = 0;
    mockAlibaba({
        query_voice: () => Response.json({ output: { status: "UNDEPLOYED" } }),
        delete_voice: () =>
            new Response(VOICE_ID, { status: ++deletes === 1 ? 500 : 200 }),
    });
    const error = vi.fn();
    const speak = vi.fn();
    await expect(
        withClonedVoice(
            {
                targetModel: "qwen-audio-3.1-tts-flash",
                clip: CLIP,
                apiKey: "test",
                log: { error } as never,
            },
            speak,
        ),
    ).rejects.toMatchObject({ status: 400 });
    expect(speak).not.toHaveBeenCalled();
    expect(deletes).toBe(2);
    expect(JSON.stringify(error.mock.calls)).not.toContain(VOICE_ID);
});

it("returns the speech and logs an error when the voice cannot be deleted", async () => {
    const { steps } = mockAlibaba({
        delete_voice: () => new Response(VOICE_ID, { status: 500 }),
    });
    const error = vi.fn();
    await expect(
        withClonedVoice(
            {
                targetModel: "qwen-audio-3.1-tts-flash",
                clip: CLIP,
                apiKey: "test",
                log: { error } as never,
            },
            async () => "speech",
        ),
    ).resolves.toBe("speech");
    expect(steps.filter((step) => step === "delete_voice")).toHaveLength(3);
    expect(error).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(error.mock.calls)).not.toContain(VOICE_ID);
}, 15_000);

it("deletes only our own voices that are over an hour old", async () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    const voice = (voice_id: string, gmt_create: string) => ({
        voice_id,
        gmt_create,
    });
    const deleted: unknown[] = [];
    const { bodies } = mockAlibaba({
        list_voice: () =>
            Response.json({
                output: {
                    voice_list: [
                        voice("model-polliclone-old", "2026-12-23 10:59:59"),
                        voice("model-polliclone-stuck", "2026-12-22 09:00:00"),
                        voice(
                            "model-polliclone-running",
                            "2026-12-23 11:00:01",
                        ),
                        voice("model-polliclone-undated", "unknown"),
                        voice("model-someone-else", "2026-01-01 00:00:00"),
                    ],
                },
            }),
        delete_voice: ({ input }) => {
            deleted.push(input.voice_id);
            return new Response(null, {
                status: input.voice_id === "model-polliclone-old" ? 500 : 200,
            });
        },
    });

    // One failed delete neither stops the others nor puts an ID in the error.
    await expect(deleteLeftoverVoices("key", now)).rejects.toThrow(
        /^1 voices could not be deleted$/,
    );
    expect(deleted).toEqual(["model-polliclone-old", "model-polliclone-stuck"]);
    expect(bodies.list_voice.input.prefix).toBe("polliclone");
});
