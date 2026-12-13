import { afterEach, describe, expect, it, vi } from "vitest";
import {
    generateDeepInfraSpeech,
    generateLyria3Clip,
    generateOpenAISpeech,
    generateOpenRouterFishSpeech,
    generateOpenRouterGeminiSpeech,
    generateQwenTts,
    generateXaiSpeech,
    readOpenRouterSpeechUsage,
} from "../../src/routes/audio.ts";

const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
} as never;

afterEach(() => {
    vi.restoreAllMocks();
});

/**
 * Every first-party speech fetch in this file must carry a deadline: on
 * unpatched main none of them does, so a silent model server pins the
 * request (and its generation slot) indefinitely. This is the recorded
 * issue-125 handoff fleet — the synthesis legs that branch did not reach
 * plus the OpenRouter speech-usage poll.
 */
describe("Speech fetch deadlines (issue 187 — the issue-125 handoff fleet)", () => {
    function mockProvider() {
        // A fresh Response per call: a shared instance would have its body
        // locked by the first consumer. The body satisfies every consumer:
        // the usage poll reads data.*, Qwen reads output.audio.url, the
        // inline-JSON legs parse the whole object.
        return vi.fn().mockImplementation(() =>
            Promise.resolve(
                new Response(
                    JSON.stringify({
                        data: {
                            native_tokens_prompt: 1,
                            native_tokens_completion: 2,
                            total_cost: 0,
                        },
                        output: {
                            audio: {
                                url: "https://artifact.example/audio.wav",
                            },
                        },
                        usage: { characters: 5 },
                    }),
                    { headers: { "content-type": "application/json" } },
                ),
            ),
        );
    }

    function withMockedFetch() {
        const fetchMock = mockProvider();
        vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as never);
        return fetchMock;
    }

    // Each function's first fetch is the provider synthesis (or usage-poll)
    // call; artifact downloads (issue 115's family) only follow it.
    function firstCallSignal(fetchMock: ReturnType<typeof vi.fn>) {
        const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
        return init?.signal;
    }

    it("generateLyria3Clip passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateLyria3Clip({
            prompt: "hello",
            responseFormat: "mp3",
            projectId: "project",
            accessToken: "token",
            log,
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("generateQwenTts passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateQwenTts({
            modelName: "qwen/qwen3-tts-flash",
            text: "hello",
            voice: "alloy",
            apiKey: "test-key",
            log,
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("generateOpenRouterFishSpeech passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateOpenRouterFishSpeech({
            text: "hello",
            voice: "alloy",
            responseFormat: "mp3",
            apiKey: "test-key",
            log,
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("readOpenRouterSpeechUsage passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await readOpenRouterSpeechUsage("gen-test", "test-key").catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("generateOpenRouterGeminiSpeech passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateOpenRouterGeminiSpeech({
            modelName: "google/gemini-3.8-flash-tts",
            upstreamModel: "google/gemini-3.8-flash-tts",
            text: "hello",
            voice: "alloy",
            responseFormat: "pcm",
            apiKey: "test-key",
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("generateXaiSpeech passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateXaiSpeech({
            text: "hello",
            voice: "alloy",
            responseFormat: "mp3",
            apiKey: "test-key",
            log,
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("generateOpenAISpeech passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateOpenAISpeech({
            modelName: "openai/tts-1",
            text: "hello",
            voice: "alloy",
            responseFormat: "mp3",
            apiKey: "test-key",
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });

    it("generateDeepInfraSpeech passes a deadline", async () => {
        const fetchMock = withMockedFetch();
        await generateDeepInfraSpeech({
            modelName: "sesame/csm-1b",
            text: "hello",
            voice: "alloy",
            responseFormat: "mp3",
            apiKey: "test-key",
            log,
        }).catch(() => {});
        expect(firstCallSignal(fetchMock)).toBeInstanceOf(AbortSignal);
    });
});
