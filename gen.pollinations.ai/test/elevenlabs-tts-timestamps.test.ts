import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { FALLBACK_TARGET_HEADER } from "@shared/registry/usage-headers.ts";
import {
    createTestApiKey,
    test as workerTest,
} from "@shared/test/fixtures/index.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import {
    generateElevenLabsSpeech,
    generateElevenLabsSpeechWithTimestamps,
} from "../src/routes/audio.ts";
import { resetGenerationModelRegistryCache } from "./helpers/catalog-cache.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const log = {
    info: vi.fn(),
    warn: vi.fn(),
} as never;

async function fetchGen(input: RequestInfo | URL, init?: RequestInit) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(input, init),
        withInlineGenerationCoordinator(env),
        ctx,
    );
    return {
        response,
        wait: () => waitOnExecutionContext(ctx),
    };
}

const providerResponse = {
    audio_base64: "SUQz",
    alignment: {
        characters: ["H", "i"],
        character_start_times_seconds: [0, 0.1],
        character_end_times_seconds: [0.1, 0.2],
    },
    normalized_alignment: {
        characters: ["H", "i"],
        character_start_times_seconds: [0, 0.1],
        character_end_times_seconds: [0.1, 0.2],
    },
};

describe("ElevenLabs timestamped TTS", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("requests aligned audio and attaches exact character usage", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(Response.json(providerResponse));

        const response = await generateElevenLabsSpeechWithTimestamps({
            modelName: "elevenlabs/eleven-flash-v2.5",
            text: "Hi",
            voice: "nova",
            responseFormat: "wav",
            seed: 42,
            apiKey: "test-eleven-key",
            log,
        });

        const request = new Request(
            fetchMock.mock.calls[0][0],
            fetchMock.mock.calls[0][1],
        );
        expect(request.url).toContain(
            "/v1/text-to-speech/MF3mGyEYCl7XYWbV9V6O/with-timestamps?output_format=wav_44100",
        );
        await expect(request.json()).resolves.toMatchObject({
            text: "Hi",
            model_id: "eleven_flash_v2_5",
            seed: 42,
        });
        expect(response.headers.get("x-usage-completion-audio-tokens")).toBe(
            "2",
        );
        await expect(response.json()).resolves.toEqual(providerResponse);
    });

    describe.each([
        ["speech", generateElevenLabsSpeech],
        ["timestamps", generateElevenLabsSpeechWithTimestamps],
    ] as const)("Flash v2 %s billing", (_name, generate) => {
        // ElevenLabs usage analytics metered 48 characters for this text; its
        // header reports 12 rounded credits, which convert to 50.
        const tagged = `<phoneme alphabet="cmu-arpabet" ph="${Array(12).fill("HH AH0 L OW1").join(" ")}">hi</phoneme>`;
        it.each([
            ["plain text by Unicode character", "Hi 😀", "1", "4"],
            ["unmetered plain text the same way", "Hi 😀", null, "4"],
            ["a less-than sign as plain text", "1 < 23", null, "6"],
            ["both comparison signs", "2 < 3 and 5 > 4", null, "15"],
            ["a comparison without spaces", "a<b", null, "3"],
            ["metered comparison signs exactly", "1 < 23", "1", "6"],
            ["a phoneme tag by rounded credits", tagged, "12", "50"],
            ["a tag the model ignores by credits", "<b>a</b>", "1", "4"],
        ])("counts %s", async (_case, text, credits, billed) => {
            const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json(providerResponse, {
                    headers: credits ? { "character-cost": credits } : {},
                }),
            );
            const response = await generate({
                modelName: "elevenlabs/eleven-flash-v2",
                text,
                voice: "nova",
                responseFormat: "mp3",
                apiKey: "test-eleven-key",
                log,
            });
            expect(
                response.headers.get("x-usage-completion-audio-tokens"),
            ).toBe(billed);
            const request = new Request(
                fetchMock.mock.calls[0][0],
                fetchMock.mock.calls[0][1],
            );
            await expect(request.json()).resolves.toMatchObject({
                text,
                model_id: "eleven_flash_v2",
            });
            await response.arrayBuffer();
        });

        it.each([null, "0", "-1", "unknown"])(
            "rejects markup when the provider reports %s credits",
            async (credits) => {
                vi.spyOn(globalThis, "fetch").mockResolvedValue(
                    Response.json(providerResponse, {
                        headers: credits ? { "character-cost": credits } : {},
                    }),
                );
                await expect(
                    generate({
                        modelName: "elevenlabs/eleven-flash-v2",
                        text: tagged,
                        voice: "nova",
                        responseFormat: "mp3",
                        apiKey: "test-eleven-key",
                        log,
                    }),
                ).rejects.toMatchObject({ status: 502 });
            },
        );
    });

    describe.each([
        ["elevenlabs/eleven-v4", "eleven_v4", {}],
        ["elevenlabs/eleven-v4-turbo", "eleven_v4_turbo", {}],
        [
            "elevenlabs/eleven-v3-conversational",
            "eleven_v3_conversational",
            { style: 0, use_speaker_boost: true },
        ],
    ] as const)("%s", (modelName, modelId, extraSettings) => {
        it.each([
            ["speech", generateElevenLabsSpeech],
            ["timestamps", generateElevenLabsSpeechWithTimestamps],
        ] as const)(
            "%s counts Unicode and sends only supported settings",
            async (_name, generate) => {
                const fetchMock = vi
                    .spyOn(globalThis, "fetch")
                    .mockResolvedValue(Response.json(providerResponse));
                const response = await generate({
                    modelName,
                    text: "Hi 😀",
                    voice: "nova",
                    responseFormat: "mp3",
                    seed: 42,
                    apiKey: "test-eleven-key",
                    log,
                });
                expect(
                    response.headers.get("x-usage-completion-audio-tokens"),
                ).toBe("4");
                const request = new Request(
                    fetchMock.mock.calls[0][0],
                    fetchMock.mock.calls[0][1],
                );
                await expect(request.json()).resolves.toEqual({
                    text: "Hi 😀",
                    model_id: modelId,
                    seed: 42,
                    voice_settings: {
                        stability: 0.5,
                        similarity_boost: 0.75,
                        ...extraSettings,
                    },
                });
                await response.arrayBuffer();
            },
        );

        it.each([
            ["speech", generateElevenLabsSpeech],
            ["timestamps", generateElevenLabsSpeechWithTimestamps],
        ] as const)(
            "%s classifies provider voice errors without masking missing routes",
            async (_name, generate) => {
                const fetchMock = vi.spyOn(globalThis, "fetch");
                for (const [code, status] of [
                    ["voice_not_found", 400],
                    ["not_found", 502],
                ] as const) {
                    const body = JSON.stringify({
                        detail: { status: code, message: "Not found" },
                    });
                    fetchMock.mockResolvedValue(
                        new Response(body, {
                            status: 404,
                            headers: { "content-type": "application/json" },
                        }),
                    );
                    await expect(
                        generate({
                            modelName,
                            text: "Hi",
                            voice: "x",
                            responseFormat: "mp3",
                            apiKey: "test-eleven-key",
                            log,
                        }),
                    ).rejects.toMatchObject({
                        status,
                        upstreamStatus: 404,
                        responseBody: body,
                    });
                }
            },
        );

        it("rejects FLAC before calling the speech provider", async () => {
            const fetchMock = vi.spyOn(globalThis, "fetch");
            await expect(
                generateElevenLabsSpeech({
                    modelName,
                    text: "Hi 😀",
                    voice: "nova",
                    responseFormat: "flac",
                    apiKey: "test-eleven-key",
                    log,
                }),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });

    it("rejects non-JSON provider responses", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(new Uint8Array([1, 2, 3]), {
                headers: { "content-type": "audio/mpeg" },
            }),
        );

        await expect(
            generateElevenLabsSpeechWithTimestamps({
                modelName: "elevenlabs/eleven-v3",
                text: "Hi",
                voice: "nova",
                responseFormat: "mp3",
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("encodes custom voice IDs at the provider URL boundary", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(Response.json(providerResponse));

        await generateElevenLabsSpeechWithTimestamps({
            modelName: "elevenlabs/eleven-v3",
            text: "Hi",
            voice: "custom/voice?output_format=pcm_44100",
            responseFormat: "mp3",
            apiKey: "test-eleven-key",
            log,
        });

        const requestUrl = String(fetchMock.mock.calls[0][0]);
        expect(requestUrl).toContain(
            "/text-to-speech/custom%2Fvoice%3Foutput_format%3Dpcm_44100/with-timestamps",
        );
        expect(new URL(requestUrl).searchParams.get("output_format")).toBe(
            "mp3_44100_128",
        );
    });
});

workerTest(
    "rejects unsupported FLAC instead of returning PCM under the wrong format",
    async ({ paidApiKey }) => {
        const { response, wait } = await fetchGen(
            "https://gen.pollinations.ai/v1/audio/speech/with-timestamps",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: "elevenlabs/eleven-v3",
                    input: "Do not call the provider.",
                    response_format: "flac",
                }),
            },
        );

        try {
            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    message: expect.stringContaining(
                        "supports mp3, opus, aac, wav, and pcm",
                    ),
                },
            });
        } finally {
            await wait();
        }
    },
);

describe("Flash v2 input limit and missing metering", () => {
    const model = "elevenlabs/eleven-flash-v2";
    const speechRequests = {
        simple: (input: string) => ({
            path: `/audio/${encodeURIComponent(input)}?model=${model}`,
            body: undefined,
        }),
        speech: (input: string) => ({
            path: "/v1/audio/speech",
            body: { model, input },
        }),
        timestamps: (input: string) => ({
            path: "/v1/audio/speech/with-timestamps",
            body: { model, input },
        }),
        chat: (input: string) => ({
            path: "/v1/chat/completions",
            body: { model, messages: [{ role: "user", content: input }] },
        }),
        responses: (input: string) => ({
            path: "/v1/responses",
            body: { model, input },
        }),
    };

    /** Runs one request against a mocked provider that reports no metering. */
    async function send(route: keyof typeof speechRequests, input: string) {
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        let providerCalls = 0;
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (target, init) => {
                const { hostname, pathname } = new URL(
                    new Request(target, init).url,
                );
                if (hostname !== "api.elevenlabs.io") {
                    return Response.json({ data: [] });
                }
                providerCalls++;
                return pathname.endsWith("/with-timestamps")
                    ? Response.json(providerResponse)
                    : new Response("ID3", {
                          headers: { "content-type": "audio/mpeg" },
                      });
            });
        const ctx = createExecutionContext();
        try {
            const { path, body } = speechRequests[route](input);
            const response = await worker.fetch(
                new Request(`https://gen.pollinations.ai${path}`, {
                    method: body ? "POST" : "GET",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: body && JSON.stringify(body),
                }),
                withInlineGenerationCoordinator({
                    ...env,
                    ELEVENLABS_API_KEY: "test-eleven-key",
                } as unknown as CloudflareBindings),
                ctx,
            );
            const text = await response.text();
            await waitOnExecutionContext(ctx);
            const wallet = await env.DB.prepare(
                "SELECT pack_balance FROM user WHERE id = ?",
            )
                .bind(userId)
                .first<{ pack_balance: number }>();
            return {
                status: response.status,
                text,
                providerCalls,
                balance: wallet?.pack_balance,
            };
        } finally {
            fetchMock.mockRestore();
        }
    }

    workerTest.for(
        Object.keys(speechRequests) as (keyof typeof speechRequests)[],
    )("%s rejects 10,001 characters before the provider", async (route) => {
        const result = await send(route, "a".repeat(10_001));
        expect(result).toMatchObject({
            status: 400,
            providerCalls: 0,
            balance: 100,
        });
        expect(result.text).toContain("10000");
    });

    workerTest("accepts 10,000 characters on the simple route", async () => {
        // The emoji is two UTF-16 units but counts as one character.
        const result = await send("simple", `${"a".repeat(9_999)}😀`);
        expect(result).toMatchObject({ status: 200, providerCalls: 1 });
        expect(result.balance).toBeCloseTo(99.6);
    });

    workerTest.for(["simple", "speech", "timestamps", "chat"] as const)(
        "%s returns 502 for markup without metering",
        async (route) => {
            const result = await send(route, "Say <b>hi</b>.");
            expect(result).toMatchObject({
                status: 502,
                providerCalls: 1,
                balance: 100,
            });
            expect(result.text).toContain("valid usage metering");
        },
    );
});

workerTest(
    "uses the shared fallback loop for audio",
    async ({ paidApiKey }) => {
        const source = getRegistryModelDefinition("elevenlabs/eleven-v3");
        const previousFallbacks = source.fallbacks;
        const fetchMock = vi.spyOn(globalThis, "fetch");
        const ctx = createExecutionContext();
        try {
            source.fallbacks = ["elevenlabs/eleven-flash-v2.5"];
            await resetGenerationModelRegistryCache(env);
            const providerModels: string[] = [];
            fetchMock.mockImplementation(async (input, init) => {
                const request = new Request(input, init);
                if (request.url.includes("public_model_stats.json")) {
                    return Response.json({ data: [] });
                }
                if (
                    request.url.includes("/v0/events?name=generation_event_v2")
                ) {
                    return new Response("", { status: 202 });
                }
                const body = (await request.json()) as { model_id: string };
                providerModels.push(body.model_id);
                if (body.model_id === "eleven_v3") {
                    return Response.json(
                        { error: { message: "rate limited" } },
                        { status: 429 },
                    );
                }
                return Response.json(providerResponse);
            });

            const response = await worker.fetch(
                new Request(
                    "https://gen.pollinations.ai/v1/audio/speech/with-timestamps",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${paidApiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            model: "elevenlabs/eleven-v3",
                            input: "Fallback speech",
                            voice: "nova",
                        }),
                    },
                ),
                withInlineGenerationCoordinator({
                    ...env,
                    ELEVENLABS_API_KEY: "test-eleven-key",
                } as unknown as CloudflareBindings),
                ctx,
            );

            expect(response.status).toBe(200);
            expect(response.headers.get(FALLBACK_TARGET_HEADER)).toBe(
                "config.targets[1]",
            );
            expect(response.headers.get("x-model-used")).toBe(
                "elevenlabs/eleven-flash-v2.5",
            );
            expect(response.headers.get("x-pollinations-response-format")).toBe(
                "audio-with-timestamps",
            );
            expect(response.headers.get("x-tts-voice")).toBe("nova");
            await response.arrayBuffer();
            expect(providerModels).toEqual(["eleven_v3", "eleven_flash_v2_5"]);
        } finally {
            try {
                await waitOnExecutionContext(ctx);
            } finally {
                fetchMock.mockRestore();
                source.fallbacks = previousFallbacks;
                await resetGenerationModelRegistryCache(env);
            }
        }
    },
);

for (const testCase of [
    { model: "elevenlabs/eleven-v3", format: "mp3", magic: "ID3" },
    { model: "elevenlabs/eleven-flash-v2.5", format: "wav", magic: "RIFF" },
    { model: "elevenlabs/eleven-flash-v2", format: "mp3", magic: "ID3" },
    {
        model: "elevenlabs/eleven-multilingual-v2",
        format: "opus",
        magic: "OggS",
    },
] as const) {
    workerTest.runIf(Boolean(env.ELEVENLABS_API_KEY))(
        `returns ${testCase.format} audio and alignment for ${testCase.model}`,
        async ({ paidApiKey }) => {
            const input = "Timed speech.";
            const { response, wait } = await fetchGen(
                "https://gen.pollinations.ai/v1/audio/speech/with-timestamps",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${paidApiKey}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model: testCase.model,
                        input,
                        voice: "nova",
                        response_format: testCase.format,
                    }),
                },
            );

            try {
                expect(response.status).toBe(200);
                expect(response.headers.get("content-type")).toContain(
                    "application/json",
                );
                expect(
                    response.headers.get("x-usage-completion-audio-tokens"),
                ).toBe(String(input.length));
                expect(
                    response.headers.get("x-pollinations-response-format"),
                ).toBe("audio-with-timestamps");

                const body = (await response.json()) as typeof providerResponse;
                expect(body.audio_base64.length).toBeGreaterThan(1000);
                const audioBytes = Uint8Array.from(
                    atob(body.audio_base64),
                    (character) => character.charCodeAt(0),
                );
                expect(
                    String.fromCharCode(
                        ...audioBytes.slice(0, testCase.magic.length),
                    ),
                ).toBe(testCase.magic);
                if (testCase.format === "wav") {
                    const view = new DataView(audioBytes.buffer);
                    expect(view.getUint32(4, true)).toBe(audioBytes.length - 8);
                    let offset = 12;
                    while (
                        offset + 8 <= audioBytes.length &&
                        String.fromCharCode(
                            ...audioBytes.slice(offset, offset + 4),
                        ) !== "data"
                    ) {
                        const chunkSize = view.getUint32(offset + 4, true);
                        offset += 8 + chunkSize + (chunkSize % 2);
                    }
                    expect(
                        String.fromCharCode(
                            ...audioBytes.slice(offset, offset + 4),
                        ),
                    ).toBe("data");
                    expect(view.getUint32(offset + 4, true)).toBe(
                        audioBytes.length - offset - 8,
                    );
                }
                expect(body.alignment.characters.length).toBeGreaterThan(0);
                expect(
                    body.alignment.character_start_times_seconds.length,
                ).toBe(body.alignment.characters.length);
                expect(body.alignment.character_end_times_seconds.length).toBe(
                    body.alignment.characters.length,
                );
                expect(
                    body.normalized_alignment.characters.length,
                ).toBeGreaterThan(0);
            } finally {
                await wait();
            }
        },
        30_000,
    );
}
