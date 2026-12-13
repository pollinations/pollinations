import { UpstreamError } from "@shared/error.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    generateLyria3Clip,
    generateQwenTts,
    generateStableAudio3Large,
    generateStableAudio3Medium,
} from "../../src/routes/audio.ts";

const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
} as never;

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

/**
 * The remaining inline-TTS legs whose provider JSON reads are bare
 * (`response.json()` — unbounded, uncaught) and whose post-paid failure
 * paths settle $0. On unpatched main every malformed-body case surfaces as a
 * raw SyntaxError 500 and every failure-path receipt is undefined.
 */
describe("TTS inline reads and post-paid settlement (issue 190)", () => {
    function mockFetch(handler: (url: string) => Response) {
        const fetchMock = vi.fn((url: unknown, _init?: RequestInit) =>
            Promise.resolve(handler(String(url))),
        );
        vi.spyOn(globalThis, "fetch").mockImplementation(
            fetchMock as unknown as typeof fetch,
        );
        return fetchMock;
    }

    async function catchError(fn: () => Promise<unknown>) {
        try {
            await fn();
            return undefined;
        } catch (error) {
            return error;
        }
    }

    describe("generateLyria3Clip (Vertex interactions)", () => {
        const opts = () => ({
            prompt: "a happy tune",
            responseFormat: "mp3",
            projectId: "proj",
            accessToken: "tok",
            log,
        });

        it("settles one clip when the provider completed without audio", async () => {
            mockFetch(() =>
                Response.json({ status: "completed", outputs: [] }),
            );
            const error = (await catchError(() =>
                generateLyria3Clip(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe(
                "Lyria returned no completed MP3 audio output",
            );
            expect(error.billedUsage).toEqual({ completionAudioTokens: 1 });
        });

        it("returns a clean 502 on a malformed body", async () => {
            mockFetch(
                () =>
                    new Response("not-json{{", {
                        headers: { "content-type": "application/json" },
                    }),
            );
            const error = (await catchError(() =>
                generateLyria3Clip(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe(
                "Lyria returned invalid JSON for the interaction.",
            );
            expect(error.billedUsage).toBeUndefined();
        });

        it("rejects an oversized interaction body by the declared length", async () => {
            mockFetch(
                () =>
                    new Response("{}", {
                        headers: {
                            "content-type": "application/json",
                            "content-length": String(64 * 1024 * 1024 + 1),
                        },
                    }),
            );
            const error = (await catchError(() =>
                generateLyria3Clip(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toContain("too large");
        });

        it("passes the completed clip through (control)", async () => {
            mockFetch(() =>
                Response.json({
                    status: "completed",
                    outputs: [
                        {
                            type: "audio",
                            mime_type: "audio/mpeg",
                            data: "QUJD", // "ABC"
                        },
                    ],
                }),
            );
            const response = await generateLyria3Clip(opts());
            expect(response.status).toBe(200);
            expect(new Uint8Array(await response.arrayBuffer())).toEqual(
                new Uint8Array([65, 66, 67]),
            );
        });
    });

    describe("generateQwenTts (DashScope)", () => {
        const opts = () => ({
            modelName: "qwen/qwen3-tts-flash" as const,
            text: "hello world",
            voice: "alloy",
            apiKey: "test-key",
            log,
        });

        it("settles the input characters on a malformed body", async () => {
            mockFetch(
                () =>
                    new Response("garbage{{", {
                        headers: { "content-type": "application/json" },
                    }),
            );
            const error = (await catchError(() =>
                generateQwenTts(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe("Qwen TTS returned invalid JSON.");
            expect(error.billedUsage).toEqual({
                completionAudioTokens: "hello world".length,
            });
        });

        it("settles the provider-reported characters when the audio URL is missing", async () => {
            mockFetch(() =>
                Response.json({
                    output: {},
                    usage: { characters: 42 },
                }),
            );
            const error = (await catchError(() =>
                generateQwenTts(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe("Qwen TTS response missing audio URL");
            expect(error.billedUsage).toEqual({ completionAudioTokens: 42 });
        });

        it("settles the input length when no usage was reported", async () => {
            mockFetch(() => Response.json({ output: {} }));
            const error = (await catchError(() =>
                generateQwenTts(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.billedUsage).toEqual({
                completionAudioTokens: "hello world".length,
            });
        });

        it("serves a successful synthesis (control)", async () => {
            mockFetch((url) =>
                url.includes("dashscope")
                    ? Response.json({
                          output: {
                              audio: { url: "https://artifact.example/a.wav" },
                          },
                          usage: { characters: 7 },
                      })
                    : new Response(new Uint8Array([1, 2, 3])),
            );
            const response = await generateQwenTts(opts());
            expect(response.status).toBe(200);
        });
    });

    describe("generateStableAudio3Medium (fal)", () => {
        const opts = () => ({
            prompt: "a drum roll",
            responseFormat: "mp3",
            falKey: "test-fal",
            log,
        });

        it("settles the flat fee when a COMPLETED job returns no audio", async () => {
            mockFetch((url) => {
                if (url.includes("queue.fal.run/fal-ai/stable-audio-3"))
                    return Response.json({
                        status_url: "https://queue.fal.run/status",
                        response_url: "https://queue.fal.run/result",
                    });
                if (url.endsWith("/status"))
                    return Response.json({ status: "COMPLETED" });
                if (url.endsWith("/result")) return Response.json({});
                throw new Error(`unexpected ${url}`);
            });
            vi.useFakeTimers();
            const settled = catchError(() =>
                generateStableAudio3Medium(opts()),
            );
            await vi.advanceTimersByTimeAsync(5_100);
            const error = (await settled) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe(
                "Stable Audio 3 Medium returned no audio URL",
            );
            expect(error.billedUsage).toEqual({
                completionAudioTokens: 1,
                promptAudioTokens: 0,
            });
        });

        it("settles the flat fee when the artifact download fails", async () => {
            mockFetch((url) => {
                if (url.includes("queue.fal.run/fal-ai/stable-audio-3"))
                    return Response.json({
                        status_url: "https://queue.fal.run/status",
                        response_url: "https://queue.fal.run/result",
                    });
                if (url.endsWith("/status"))
                    return Response.json({ status: "COMPLETED" });
                if (url.endsWith("/result"))
                    return Response.json({
                        audio: { url: "https://fal.media/out.mp3" },
                    });
                return new Response("gone", { status: 503 });
            });
            vi.useFakeTimers();
            const settled = catchError(() =>
                generateStableAudio3Medium(opts()),
            );
            await vi.advanceTimersByTimeAsync(5_100);
            const error = (await settled) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.billedUsage).toEqual({
                completionAudioTokens: 1,
                promptAudioTokens: 0,
            });
        });

        it("serves a successful render (control)", async () => {
            mockFetch((url) => {
                if (url.includes("queue.fal.run/fal-ai/stable-audio-3"))
                    return Response.json({
                        status_url: "https://queue.fal.run/status",
                        response_url: "https://queue.fal.run/result",
                    });
                if (url.endsWith("/status"))
                    return Response.json({ status: "COMPLETED" });
                if (url.endsWith("/result"))
                    return Response.json({
                        audio: { url: "https://fal.media/out.mp3" },
                    });
                return new Response(new Uint8Array([9, 9, 9]));
            });
            vi.useFakeTimers();
            const settled = generateStableAudio3Medium(opts());
            await vi.advanceTimersByTimeAsync(5_100);
            const response = await settled;
            expect(response.status).toBe(200);
        });
    });

    describe("generateStableAudio3Large (Stability direct)", () => {
        const opts = () => ({
            prompt: "a long drone",
            responseFormat: "wav",
            apiKey: "test-key",
            log,
        });

        it("gives the paid submit fetch a deadline", async () => {
            const fetchMock = mockFetch(() => Response.json({ id: "job-1" }));
            await generateStableAudio3Large(opts()).catch(() => {});
            const init = fetchMock.mock.calls[0]?.[1];
            expect(init?.signal).toBeInstanceOf(AbortSignal);
        });

        it("returns a clean 502 on a malformed submission body", async () => {
            mockFetch(
                () =>
                    new Response("nope{{", {
                        headers: { "content-type": "application/json" },
                    }),
            );
            const error = (await catchError(() =>
                generateStableAudio3Large(opts()),
            )) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe(
                "Stable Audio 3 Large returned invalid JSON for the submission.",
            );
        });

        it("settles the flat fee when the poll window expires", async () => {
            vi.useFakeTimers();
            mockFetch((url) => {
                if (url.includes("/stable-audio/"))
                    return Response.json({ id: "job-1" });
                return new Response(null, { status: 202 });
            });
            const settled = catchError(() => generateStableAudio3Large(opts()));
            await vi.advanceTimersByTimeAsync(185_000);
            const error = (await settled) as UpstreamError;
            expect(error).toBeInstanceOf(UpstreamError);
            expect(error.message).toBe(
                "Stable Audio 3 Large generation timed out",
            );
            expect(error.billedUsage).toEqual({ completionAudioTokens: 1 });
        });

        it("serves a successful render (control)", async () => {
            mockFetch((url) => {
                if (url.includes("/stable-audio/"))
                    return Response.json({ id: "job-1" });
                if (url.includes("/results/"))
                    return new Response(new Uint8Array([1, 2]), {
                        status: 200,
                        headers: { "content-type": "audio/wav" },
                    });
                throw new Error(`unexpected ${url}`);
            });
            const response = await generateStableAudio3Large(opts());
            expect(response.status).toBe(200);
        });
    });
});
