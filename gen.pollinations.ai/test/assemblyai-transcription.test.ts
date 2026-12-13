import { afterEach, describe, expect, it, vi } from "vitest";
import { transcribeWithAssemblyAi } from "../src/routes/assemblyai-transcription.ts";

const log = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
} as never;

function jsonResponse(body: unknown): Response {
    return Response.json(body);
}

describe("transcribeWithAssemblyAi", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it("submits only Universal-3.5 Pro and bills the canonical model", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    upload_url: "https://cdn.assemblyai.com/upload/test-audio",
                }),
            )
            .mockResolvedValueOnce(jsonResponse({ id: "transcript-id" }))
            .mockResolvedValueOnce(
                jsonResponse({
                    id: "transcript-id",
                    status: "completed",
                    text: "hello world",
                    audio_duration: 12,
                    language_code: "en_us",
                    speech_model_used: "universal-3-5-pro",
                    words: [
                        { text: "hello", start: 0, end: 500 },
                        { text: "world", start: 600, end: 1200 },
                    ],
                }),
            );
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeWithAssemblyAi({
            file: new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
            model: "assemblyai/universal-3.5-pro",
            apiKey: "test-key",
            responseFormat: "verbose_json",
            language: "en",
            prompt: "Names include Pollinations.",
            temperature: 0,
            log,
        });

        expect(response.headers.get("x-model-used")).toBe(
            "assemblyai/universal-3.5-pro",
        );
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("12");
        await expect(response.json()).resolves.toMatchObject({
            text: "hello world",
            language: "en_us",
            duration: 12,
            words: [
                { word: "hello", start: 0, end: 0.5 },
                { word: "world", start: 0.6, end: 1.2 },
            ],
        });

        const submitBody = JSON.parse(
            (fetchMock.mock.calls[1][1] as RequestInit).body as string,
        );
        expect(submitBody).toMatchObject({
            audio_url: "https://cdn.assemblyai.com/upload/test-audio",
            speech_models: ["universal-3-5-pro"],
            language_code: "en_us",
            prompt: "Names include Pollinations.",
            temperature: 0,
        });
    });

    it("returns subtitle text with usage headers", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    upload_url: "https://cdn.assemblyai.com/upload/test-audio",
                }),
            )
            .mockResolvedValueOnce(jsonResponse({ id: "transcript-id" }))
            .mockResolvedValueOnce(
                jsonResponse({
                    id: "transcript-id",
                    status: "completed",
                    text: "hello world",
                    audio_duration: 3,
                    speech_model_used: "universal-3-5-pro",
                }),
            )
            .mockResolvedValueOnce(new Response("WEBVTT\n\n00:00.000 -->"));
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeWithAssemblyAi({
            file: new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
            model: "assemblyai/universal-3.5-pro",
            apiKey: "test-key",
            responseFormat: "vtt",
            log,
        });

        expect(response.headers.get("x-model-used")).toBe(
            "assemblyai/universal-3.5-pro",
        );
        expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe("3");
        await expect(response.text()).resolves.toContain("WEBVTT");
        expect(fetchMock.mock.calls[3][0]).toBe(
            "https://api.assemblyai.com/v2/transcript/transcript-id/vtt",
        );
    });

    it("supports OpenAI-compatible diarized_json responses", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    upload_url: "https://cdn.assemblyai.com/upload/test-audio",
                }),
            )
            .mockResolvedValueOnce(jsonResponse({ id: "transcript-id" }))
            .mockResolvedValueOnce(
                jsonResponse({
                    id: "transcript-id",
                    status: "completed",
                    text: "hello there general kenobi",
                    audio_duration: 8,
                    language_code: "en_us",
                    speech_model_used: "universal-3-5-pro",
                    utterances: [
                        {
                            speaker: "A",
                            text: "hello there",
                            start: 0,
                            end: 1200,
                        },
                        {
                            speaker: "B",
                            text: "general kenobi",
                            start: 2000,
                            end: 3400,
                        },
                    ],
                }),
            );
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeWithAssemblyAi({
            file: new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
            model: "assemblyai/universal-3.5-pro",
            apiKey: "test-key",
            responseFormat: "diarized_json",
            speakersExpected: 2,
            log,
        });

        const submitBody = JSON.parse(
            (fetchMock.mock.calls[1][1] as RequestInit).body as string,
        );
        expect(submitBody).toMatchObject({
            speaker_labels: true,
            speakers_expected: 2,
        });

        await expect(response.json()).resolves.toMatchObject({
            task: "transcribe",
            duration: 8,
            text: "hello there general kenobi",
            segments: [
                {
                    type: "transcript.text.segment",
                    id: "seg_001",
                    speaker: "A",
                    text: "hello there",
                    start: 0,
                    end: 1.2,
                },
                {
                    type: "transcript.text.segment",
                    id: "seg_002",
                    speaker: "B",
                    text: "general kenobi",
                    start: 2,
                    end: 3.4,
                },
            ],
            usage: {
                type: "duration",
                seconds: 8,
            },
        });
    });

    it("omits speaker_labels from upstream when not requested", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    upload_url: "https://cdn.assemblyai.com/upload/test-audio",
                }),
            )
            .mockResolvedValueOnce(jsonResponse({ id: "transcript-id" }))
            .mockResolvedValueOnce(
                jsonResponse({
                    id: "transcript-id",
                    status: "completed",
                    text: "hi",
                    audio_duration: 1,
                    speech_model_used: "assemblyai/universal-2",
                }),
            );
        vi.stubGlobal("fetch", fetchMock);

        await transcribeWithAssemblyAi({
            file: new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
            model: "assemblyai/universal-2",
            apiKey: "test-key",
            log,
        });

        const submitBody = JSON.parse(
            (fetchMock.mock.calls[1][1] as RequestInit).body as string,
        );
        expect(submitBody).not.toHaveProperty("speaker_labels");
        expect(submitBody).not.toHaveProperty("speakers_expected");
    });

    it("classifies bad audio AssemblyAI failures as client errors", async () => {
        const clientErrorMessages = [
            "language_detection cannot be performed on files with no spoken audio.",
            "Transcoding failed. File does not appear to contain audio. File type is text/plain (ASCII text).",
            "Transcoding failed. File type text/plain (ASCII text) may be unsupported or an unexpected error occurred.",
        ];

        for (const message of clientErrorMessages) {
            const fetchMock = vi
                .fn()
                .mockResolvedValueOnce(
                    jsonResponse({
                        upload_url:
                            "https://cdn.assemblyai.com/upload/test-audio",
                    }),
                )
                .mockResolvedValueOnce(jsonResponse({ id: "transcript-id" }))
                .mockResolvedValueOnce(
                    jsonResponse({
                        id: "transcript-id",
                        status: "error",
                        error: message,
                    }),
                );
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                transcribeWithAssemblyAi({
                    file: new File(["audio"], "audio.mp3", {
                        type: "audio/mpeg",
                    }),
                    model: "assemblyai/universal-2",
                    apiKey: "test-key",
                    log,
                }),
            ).rejects.toMatchObject({
                status: 400,
                message,
            });
        }
    });

    it("fails closed with 502 when completed transcript lacks positive duration and words", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    upload_url: "https://cdn.assemblyai.com/upload/test-audio",
                }),
            )
            .mockResolvedValueOnce(jsonResponse({ id: "transcript-id" }))
            .mockResolvedValueOnce(
                jsonResponse({
                    id: "transcript-id",
                    status: "completed",
                    text: "",
                    audio_duration: null,
                    words: [],
                }),
            );
        vi.stubGlobal("fetch", fetchMock);

        await expect(
            transcribeWithAssemblyAi({
                file: new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
                model: "assemblyai/universal-3.5-pro",
                apiKey: "test-key",
                log,
            }),
        ).rejects.toMatchObject({
            status: 502,
        });
    });

    it("attaches AbortSignal timeouts to upload, submit, poll, and subtitle fetches", async () => {
        const signals: unknown[] = [];
        const fetchMock = vi
            .fn()
            .mockImplementationOnce(async (_url, init) => {
                signals.push(init?.signal);
                return jsonResponse({
                    upload_url: "https://cdn.assemblyai.com/upload/test-audio",
                });
            })
            .mockImplementationOnce(async (_url, init) => {
                signals.push(init?.signal);
                return jsonResponse({ id: "transcript-id" });
            })
            .mockImplementationOnce(async (_url, init) => {
                signals.push(init?.signal);
                return jsonResponse({
                    id: "transcript-id",
                    status: "completed",
                    text: "hello",
                    audio_duration: 5,
                });
            })
            .mockImplementationOnce(async (_url, init) => {
                signals.push(init?.signal);
                return new Response("1\n00:00:00,000 --> 00:00:05,000\nhello\n");
            });
        vi.stubGlobal("fetch", fetchMock);

        const response = await transcribeWithAssemblyAi({
            file: new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
            model: "assemblyai/universal-3.5-pro",
            apiKey: "test-key",
            responseFormat: "srt",
            log,
        });

        expect(response.status).toBe(200);
        expect(signals).toHaveLength(4);
        for (const signal of signals) {
            expect(signal).toBeInstanceOf(AbortSignal);
        }
    });
});
