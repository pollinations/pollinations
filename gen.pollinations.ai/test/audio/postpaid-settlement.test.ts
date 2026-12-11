import { describe, expect, it, vi } from "vitest";
import {
    generateOpenRouterGeminiSpeech,
    generateQwenTts,
    generateSoundEffect,
    generateStableAudio3Medium,
} from "../../src/routes/audio.ts";

const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
} as never;

/** fal queue chain: submit → poll (COMPLETED) → result. */
const mockFalQueue = (
    result: Response,
    artifact?: Response,
): ReturnType<typeof vi.spyOn> => {
    const spy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
            Response.json({
                status_url: "https://queue.fal.run/status",
                response_url: "https://queue.fal.run/result",
            }),
        )
        .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
        .mockResolvedValueOnce(result);
    if (artifact) spy.mockResolvedValueOnce(artifact);
    return spy;
};

/**
 * Settlement bills failures only from `error.billedUsage`
 * (middleware/track.ts). Each synthesis leg below throws AFTER the
 * provider's paid event — fal completed the job, DashScope answered 200,
 * OpenRouter delivered the pcm — so the throw must carry the usage the
 * success path would have reported, or the platform pays for a
 * generation the caller was never billed for.
 */
describe("post-paid failure settlement on synthesis legs", () => {
    it("SFX fal: a completed job with no audio URL settles fal's units", async () => {
        vi.useFakeTimers();
        mockFalQueue(
            Response.json(
                { other: 1 },
                { headers: { "x-fal-billable-units": "2" } },
            ),
        );
        const pending = generateSoundEffect({
            modelName: "elevenlabs/eleven-text-to-sound-v3:fal",
            prompt: "a door closes",
            durationSeconds: 1,
            apiKey: "test-eleven",
            falKey: "test-fal",
            log,
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5000);
        const error = await pending;
        expect(error).toMatchObject({
            status: 502,
            billedUsage: { completionAudioSeconds: 2 },
        });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("SFX fal: an unparseable result body still settles fal's units", async () => {
        vi.useFakeTimers();
        mockFalQueue(
            new Response("not-json{", {
                headers: { "x-fal-billable-units": "3" },
            }),
        );
        const pending = generateSoundEffect({
            modelName: "elevenlabs/eleven-text-to-sound-v2:fal",
            prompt: "a door closes",
            durationSeconds: 1,
            apiKey: "test-eleven",
            falKey: "test-fal",
            log,
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5000);
        const error = await pending;
        // Unpatched this is a raw SyntaxError (no status, no settlement).
        expect(error).toMatchObject({
            status: 502,
            billedUsage: { completionAudioSeconds: 3 },
        });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("SFX fal: an artifact download failure settles fal's units", async () => {
        vi.useFakeTimers();
        mockFalQueue(
            Response.json(
                { audio: { url: "https://fal.media/sfx.mp3" } },
                { headers: { "x-fal-billable-units": "2" } },
            ),
            new Response("gone", { status: 500 }),
        );
        const pending = generateSoundEffect({
            modelName: "elevenlabs/eleven-text-to-sound-v3:fal",
            prompt: "a door closes",
            durationSeconds: 1,
            apiKey: "test-eleven",
            falKey: "test-fal",
            log,
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5000);
        const error = await pending;
        expect(error).toMatchObject({
            billedUsage: { completionAudioSeconds: 2 },
        });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("Qwen TTS: a 200 without an audio URL settles the charged characters", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({ output: {}, usage: { characters: 42 } }),
        );
        const error = await generateQwenTts({
            modelName: "qwen/qwen3-tts-flash",
            text: "hello",
            voice: "alloy",
            apiKey: "test-dashscope",
            log,
        }).catch((e: unknown) => e);
        expect(error).toMatchObject({
            status: 502,
            billedUsage: { completionAudioTokens: 42 },
        });
        vi.restoreAllMocks();
    });

    it("Stable Audio 3 Medium: a completed job with no audio URL settles the flat fee", async () => {
        vi.useFakeTimers();
        mockFalQueue(Response.json({ other: 1 }));
        const pending = generateStableAudio3Medium({
            prompt: "steady drums",
            falKey: "test-fal",
            log,
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5000);
        const error = await pending;
        expect(error).toMatchObject({
            status: 502,
            billedUsage: { completionAudioTokens: 1, promptAudioTokens: 0 },
        });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("OpenRouter Gemini speech: an unusable usage record settles the delivered audio", async () => {
        // 2 seconds of 24 kHz 16-bit pcm → ~50 audio tokens (25/s).
        const pcm = new Uint8Array(48000 * 2);
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                new Response(pcm, {
                    headers: { "x-generation-id": "gen-123" },
                }),
            )
            .mockResolvedValueOnce(Response.json({ garbage: true }));
        const error = await generateOpenRouterGeminiSpeech({
            modelName: "google/gemini-3.8-flash-tts",
            upstreamModel: "google/gemini-3.8-flash-tts",
            text: "hello there",
            voice: "Kore",
            responseFormat: "wav",
            apiKey: "test-openrouter",
        }).catch((e: unknown) => e);
        expect(error).toMatchObject({
            status: 502,
            billedUsage: { completionAudioTokens: 50 },
        });
        vi.restoreAllMocks();
    });

    it("SFX fal happy path is unchanged", async () => {
        vi.useFakeTimers();
        mockFalQueue(
            Response.json(
                { audio: { url: "https://fal.media/sfx.mp3" } },
                { headers: { "x-fal-billable-units": "2" } },
            ),
            new Response("ID3audio"),
        );
        const pending = generateSoundEffect({
            modelName: "elevenlabs/eleven-text-to-sound-v3:fal",
            prompt: "a door closes",
            durationSeconds: 1,
            apiKey: "test-eleven",
            falKey: "test-fal",
            log,
        });
        await vi.advanceTimersByTimeAsync(5000);
        const response = await pending;
        expect(await response.text()).toBe("ID3audio");
        expect(
            response.headers.get("x-usage-completion-audio-seconds"),
        ).toBe("2");
        vi.useRealTimers();
        vi.restoreAllMocks();
    });
});
