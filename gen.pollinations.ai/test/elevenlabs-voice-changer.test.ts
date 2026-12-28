import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { apikey } from "@shared/db/better-auth.ts";
import {
    createTestApiKey,
    test as workerTest,
} from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { changeVoiceWithElevenLabs } from "../src/routes/audio.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

afterEach(teardownFetchMock);

const errorLog = vi.fn();
const log = {
    error: errorLog,
    info: vi.fn(),
    warn: vi.fn(),
} as never;

async function fetchGen(input: RequestInfo | URL, init?: RequestInit) {
    return worker.fetch(
        new Request(input, init),
        withInlineGenerationCoordinator(env),
        createExecutionContext(),
    );
}

function createOneSecondWav(): File {
    const sampleRate = 16000;
    const dataSize = sampleRate * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeAscii = (offset: number, value: string) => {
        for (let index = 0; index < value.length; index++) {
            view.setUint8(offset + index, value.charCodeAt(index));
        }
    };
    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, dataSize, true);
    return new File([buffer], "input.wav", { type: "audio/wav" });
}

const V1 = "elevenlabs/eleven-multilingual-sts-v2";
const V2 = "elevenlabs/eleven-voice-changer-v2";
// The mocked provider reports 12 credits: 1 s on v1, 12 / 12.04 s on v2.
const PRICE_OF_12_CREDITS = { [V1]: 0.002, [V2]: 0.00199336 };

describe("ElevenLabs Voice Changer", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("forwards audio to the multilingual speech-to-speech model", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(new Uint8Array([1, 2, 3]), {
                headers: {
                    "content-type": "audio/mpeg",
                    "character-cost": "12",
                },
            }),
        );

        const response = await changeVoiceWithElevenLabs({
            modelName: "elevenlabs/eleven-multilingual-sts-v2",
            audio: createOneSecondWav(),
            voice: "nova",
            responseFormat: "mp3",
            apiKey: "test-eleven-key",
            log,
        });

        const request = new Request(
            fetchMock.mock.calls[0][0],
            fetchMock.mock.calls[0][1],
        );
        const formData = await request.formData();
        expect(request.url).toContain(
            "/v1/speech-to-speech/MF3mGyEYCl7XYWbV9V6O",
        );
        expect(formData.get("model_id")).toBe("eleven_multilingual_sts_v2");
        expect(formData.get("audio")).toBeInstanceOf(File);
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("1");
    });

    it("sends the v2 model, and its singing mode only when asked", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
            async () =>
                new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "character-cost": "12" },
                }),
        );
        const sentForm = async (mode: "speech" | "singing") => {
            await changeVoiceWithElevenLabs({
                modelName: "elevenlabs/eleven-voice-changer-v2",
                mode,
                audio: createOneSecondWav(),
                voice: "nova",
                responseFormat: "mp3",
                apiKey: "test-eleven-key",
                log,
            });
            const [url, init] = fetchMock.mock.lastCall ?? [];
            return new Request(url as string, init).formData();
        };

        const speech = await sentForm("speech");
        expect(speech.get("model_id")).toBe("eleven_voice_changer_v2");
        expect(speech.has("voice_changer_mode")).toBe(false);
        const singing = await sentForm("singing");
        expect(singing.get("model_id")).toBe("eleven_voice_changer_v2");
        expect(singing.get("voice_changer_mode")).toBe("singing");
    });

    it.each([
        // Credits ElevenLabs returned for real clips, and the cost it reported
        // or implied at $0.16611 per 1K credits.
        [V2, 26, 0.004319],
        [V2, 121, 0.0201],
        [V2, 813, 0.135048],
        [V2, 3672, 0.60996],
        // v1 keeps its rounded 12 credits per second.
        [V1, 26, 0.004333],
        [V1, 3672, 0.612],
    ] as const)(
        "prices %s at %i credits as $%f",
        async (modelName, credits, usd) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "character-cost": String(credits) },
                }),
            );
            const response = await changeVoiceWithElevenLabs({
                modelName,
                audio: createOneSecondWav(),
                voice: "nova",
                responseFormat: "mp3",
                apiKey: "test-eleven-key",
                log,
            });
            const seconds = Number(
                response.headers.get("x-usage-prompt-audio-seconds"),
            );
            // Within 0.05%, so the 0.33% gap of the rounded rate would fail.
            expect((seconds * (0.12 / 60)) / usd).toBeCloseTo(1, 3);
        },
    );

    it("returns a refused copyrighted upload as a 400", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json(
                {
                    detail: {
                        status: "copyrighted_material_detected",
                        message: "Copyrighted material detected.",
                    },
                },
                { status: 400 },
            ),
        );
        await expect(
            changeVoiceWithElevenLabs({
                modelName: "elevenlabs/eleven-voice-changer-v2",
                mode: "singing",
                audio: createOneSecondWav(),
                voice: "nova",
                responseFormat: "mp3",
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining("copyrighted_material_detected"),
        });
    });

    it("encodes custom voice IDs at the provider URL boundary", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(new Uint8Array([1, 2, 3]), {
                headers: {
                    "content-type": "audio/mpeg",
                    "character-cost": "12",
                },
            }),
        );

        await changeVoiceWithElevenLabs({
            modelName: "elevenlabs/eleven-multilingual-sts-v2",
            audio: createOneSecondWav(),
            voice: "custom/voice?output_format=pcm_44100",
            responseFormat: "mp3",
            apiKey: "test-eleven-key",
            log,
        });

        const requestUrl = String(fetchMock.mock.calls[0][0]);
        expect(requestUrl).toContain(
            "/speech-to-speech/custom%2Fvoice%3Foutput_format%3Dpcm_44100",
        );
        expect(new URL(requestUrl).searchParams.get("output_format")).toBe(
            "mp3_44100_128",
        );
    });

    it("fails closed when provider metering is missing", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(new Uint8Array([1, 2, 3]), {
                headers: { "content-type": "audio/mpeg" },
            }),
        );

        await expect(
            changeVoiceWithElevenLabs({
                modelName: "elevenlabs/eleven-multilingual-sts-v2",
                audio: createOneSecondWav(),
                voice: "nova",
                responseFormat: "mp3",
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({ status: 502 });
        expect(errorLog).toHaveBeenCalledOnce();
    });
});

workerTest(
    "restricts the model to its dedicated endpoint",
    async ({ paidApiKey }) => {
        const formData = new FormData();
        formData.append("model", "eleven-voice-changer");
        formData.append("input", "Not a voice-changing request.");

        const response = await fetchGen(
            "https://gen.pollinations.ai/v1/audio/speech",
            {
                method: "POST",
                headers: { Authorization: `Bearer ${paidApiKey}` },
                body: formData,
            },
        );
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message: expect.stringContaining("/v1/audio/voice-changer"),
            },
        });
    },
);

workerTest(
    "accepts the source audio as file, like the other audio uploads",
    async ({ paidApiKey }) => {
        const formData = new FormData();
        formData.append("file", createOneSecondWav());
        // An unsupported format fails after the upload is found, before any
        // provider request.
        formData.append("response_format", "flac");

        const response = await fetchGen(
            "https://gen.pollinations.ai/v1/audio/voice-changer",
            {
                method: "POST",
                headers: { Authorization: `Bearer ${paidApiKey}` },
                body: formData,
            },
        );
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message: expect.stringContaining("response_format must be"),
            },
        });
    },
);

workerTest.runIf(Boolean(env.ELEVENLABS_API_KEY))(
    "transforms audio through the full local route",
    async ({ paidApiKey }) => {
        const formData = new FormData();
        formData.append("model", "voice-changer");
        formData.append("audio", createOneSecondWav());
        formData.append("voice", "nova");
        formData.append("response_format", "mp3");

        const response = await fetchGen(
            "https://gen.pollinations.ai/v1/audio/voice-changer",
            {
                method: "POST",
                headers: { Authorization: `Bearer ${paidApiKey}` },
                body: formData,
            },
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("audio/mpeg");
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("1");
        expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    },
);

const V1_NAMES = [
    null,
    "voice-changer",
    "speech-to-speech",
    "eleven-voice-changer",
    V1,
];
const NEEDS_V2 = "mode=singing requires";
const UNKNOWN_MODE = "mode must be speech or singing";

workerTest.for([
    // [model, mode, error message, or null when the request succeeds]
    ...V1_NAMES.flatMap((model) => [
        [model, null, null] as const,
        [model, "", null] as const,
        [model, "speech", null] as const,
        [model, "opera", null] as const,
        [model, "singing", NEEDS_V2] as const,
    ]),
    [V2, null, null] as const,
    [V2, "", null] as const,
    [V2, "speech", null] as const,
    [V2, "singing", null] as const,
    [V2, "opera", UNKNOWN_MODE] as const,
])("model %s with mode %s gives error %s", async ([model, mode, error]) => {
    const tinybird = createMockTinybird();
    const sent: FormData[] = [];
    const mocks = createFetchMock({
        tinybird,
        elevenlabs: {
            state: {},
            reset() {},
            handlerMap: {
                "api.elevenlabs.io": async (request) => {
                    sent.push(await request.formData());
                    return new Response(new Uint8Array([1, 2, 3]), {
                        headers: { "character-cost": "12" },
                    });
                },
            },
        },
    });
    await mocks.enable("elevenlabs", "tinybird");
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 1 },
        allowedModels: [V1, V2],
    });
    const form = new FormData();
    if (model !== null) form.set("model", model);
    if (mode !== null) form.set("mode", mode);
    form.set("file", createOneSecondWav());
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/audio/voice-changer", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: form,
        }),
        withInlineGenerationCoordinator({
            ...env,
            ELEVENLABS_API_KEY: "test",
        }),
        ctx,
    );
    const body = await response.text();
    await waitOnExecutionContext(ctx);
    const { packBalance } = await getUserBalance(drizzle(env.DB), userId);
    const billed = tinybird.state.events.filter((event) => event.isBilledUsage);

    if (error) {
        expect(response.status).toBe(400);
        expect(body).toContain(error);
        expect(sent).toHaveLength(0);
        expect(billed).toHaveLength(0);
        expect(packBalance).toBe(1);
        return;
    }
    const price = PRICE_OF_12_CREDITS[model === V2 ? V2 : V1];
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].get("model_id")).toBe(
        model === V2 ? "eleven_voice_changer_v2" : "eleven_multilingual_sts_v2",
    );
    expect(sent[0].get("voice_changer_mode")).toBe(
        mode === "singing" ? "singing" : null,
    );
    expect(billed).toEqual([
        expect.objectContaining({
            modelUsed: model === V2 ? V2 : V1,
            totalPrice: price,
        }),
    ]);
    expect(packBalance).toBeCloseTo(1 - price, 8);
});

workerTest.for([
    ["voice-changer,voice-changer", V1, V1, null],
    [`${V2},${V2}`, V2, V2, "singing"],
    [`${V2},${V1}`, V2, V1, null],
] as const)(
    "retries a %s list and bills only the successful attempt",
    async ([list, firstModel, modelUsed, mode]) => {
        const price = PRICE_OF_12_CREDITS[modelUsed];
        const tinybird = createMockTinybird();
        let calls = 0;
        const mocks = createFetchMock({
            tinybird,
            elevenlabs: {
                state: {},
                reset() {},
                handlerMap: {
                    "api.elevenlabs.io": async (request) => {
                        expect(request.url).toContain("/v1/speech-to-speech/");
                        const sent = await request.formData();
                        expect(sent.get("audio")).toBeInstanceOf(File);
                        expect(sent.get("voice_changer_mode")).toBe(mode);
                        calls++;
                        expect(sent.get("model_id")).toBe(
                            (calls === 1 ? firstModel : modelUsed) === V2
                                ? "eleven_voice_changer_v2"
                                : "eleven_multilingual_sts_v2",
                        );
                        if (calls === 1)
                            return new Response("unavailable", { status: 503 });
                        return new Response(new Uint8Array([1, 2, 3]), {
                            headers: {
                                "content-type": "audio/mpeg",
                                "character-cost": "12",
                            },
                        });
                    },
                },
            },
        });
        await mocks.enable("elevenlabs", "tinybird");
        const { key, id, userId } = await createTestApiKey({
            user: { packBalance: 1 },
            allowedModels: [V1, V2],
            pollenBudget: 1,
        });
        const form = new FormData();
        form.set("model", list);
        if (mode) form.set("mode", mode);
        form.set("file", createOneSecondWav());
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/audio/voice-changer", {
                method: "POST",
                headers: { Authorization: `Bearer ${key}` },
                body: form,
            }),
            withInlineGenerationCoordinator({
                ...env,
                ELEVENLABS_API_KEY: "test",
            }),
            ctx,
        );
        expect(response.status).toBe(200);
        const seconds = modelUsed === V2 ? 12 / 12.04 : 1;
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe(
            String(seconds),
        );
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
            new Uint8Array([1, 2, 3]),
        );
        await waitOnExecutionContext(ctx);
        expect(calls).toBe(2);
        expect(tinybird.state.events).toHaveLength(2);
        expect(tinybird.state.events).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    modelUsed: firstModel,
                    responseStatus: 503,
                    isBilledUsage: false,
                    isFinal: false,
                }),
                expect.objectContaining({
                    modelUsed,
                    modelProviderUsed: "elevenlabs",
                    responseStatus: 200,
                    isBilledUsage: true,
                    isFinal: true,
                    tokenCountPromptAudioSeconds: seconds,
                    totalPrice: price,
                }),
            ]),
        );
        const db = drizzle(env.DB);
        expect((await getUserBalance(db, userId)).packBalance).toBeCloseTo(
            1 - price,
            8,
        );
        const [storedKey] = await db
            .select()
            .from(apikey)
            .where(eq(apikey.id, id));
        expect(storedKey.pollenBalance).toBeCloseTo(1 - price, 8);
    },
);
