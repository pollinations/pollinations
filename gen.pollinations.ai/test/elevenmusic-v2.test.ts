import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test as fixtureTest } from "@shared/test/fixtures/index.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateVideoMusic } from "../src/audio/video-music.ts";
import worker from "../src/index.ts";
import { generateMusic } from "../src/routes/audio.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";
import { silentWav } from "./helpers/silent-wav.ts";
import { prunaSource } from "./image/fixtures/pruna-source-videos.ts";

const log = {
    info: vi.fn(),
    warn: vi.fn(),
} as never;

describe("ElevenLabs Music", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        ["elevenlabs/music-v2", "music_v2"],
        ["elevenlabs/music-v2.5", "music_v2_5"],
    ] as const)("routes %s to %s", async (modelName, modelId) => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(new Uint8Array([1, 2, 3, 4]), {
                headers: {
                    "content-type": "audio/mpeg",
                    "song-id": "generated-song",
                },
            }),
        );

        const response = await generateMusic({
            modelName,
            prompt: "upbeat synth pop",
            durationSeconds: 12,
            apiKey: "test-eleven-key",
            log,
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("song-id")).toBe("generated-song");
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const request = new Request(
            fetchMock.mock.calls[0][0],
            fetchMock.mock.calls[0][1],
        );
        expect(request.url).toBe("https://api.elevenlabs.io/v1/music");
        await expect(request.json()).resolves.toMatchObject({
            model_id: modelId,
            prompt: "upbeat synth pop",
            music_length_ms: 12000,
        });
    });

    it.each([
        ["elevenlabs/music-v2", "music_v2"],
        ["elevenlabs/music-v2.5", "music_v2_5"],
    ] as const)(
        "uploads reference audio and conditions %s with a %s plan",
        async (modelName, modelId) => {
            const fetchMock = vi
                .spyOn(globalThis, "fetch")
                .mockImplementation(async (input, init) => {
                    const request = new Request(input, init);
                    if (request.url.endsWith("/v1/music/upload")) {
                        return Response.json({
                            song_id: "reference-song",
                            composition_plan: {
                                chunks: [{ duration_ms: 10_000 }],
                            },
                        });
                    }
                    return new Response(new Uint8Array([1, 2, 3, 4]), {
                        headers: { "content-type": "audio/mpeg" },
                    });
                });

            const response = await generateMusic({
                modelName,
                prompt: "[Verse]\nPlay this as warm indie disco",
                durationSeconds: 45,
                referenceAudio: new File(["reference"], "reference.mp3", {
                    type: "audio/mpeg",
                }),
                apiKey: "test-eleven-key",
                log,
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            const uploadRequest = new Request(
                fetchMock.mock.calls[0][0],
                fetchMock.mock.calls[0][1],
            );
            expect(uploadRequest.url).toBe(
                "https://api.elevenlabs.io/v1/music/upload",
            );
            const uploadForm = await uploadRequest.formData();
            expect(uploadForm.get("file")).toBeInstanceOf(File);
            expect(uploadForm.get("extract_composition_plan")).toBe(modelId);
            expect(response.headers.get("x-usage-prompt-audio-seconds")).toBe(
                "10",
            );

            const composeRequest = new Request(
                fetchMock.mock.calls[1][0],
                fetchMock.mock.calls[1][1],
            );
            const composeBody = (await composeRequest.json()) as {
                composition_plan: {
                    chunks: Array<{
                        conditioning_ref: {
                            song_id: string;
                            range: { start_ms: number; end_ms: number };
                        };
                    }>;
                };
            };
            expect(composeBody).toMatchObject({
                model_id: modelId,
                composition_plan: {
                    chunks: [
                        {
                            text: "[Verse]\nPlay this as warm indie disco",
                            duration_ms: 45000,
                            condition_strength: "high",
                            conditioning_ref: {
                                song_id: "reference-song",
                                range: { start_ms: 0, end_ms: 30000 },
                            },
                        },
                    ],
                },
            });
        },
    );

    it("bills the paid reference upload when ElevenLabs rejects the compose request", async () => {
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (request.url.endsWith("/v1/music/upload")) {
                    return Response.json({
                        song_id: "reference-song",
                        composition_plan: {
                            chunks: [{ duration_ms: 12_500 }],
                        },
                    });
                }
                return Response.json(
                    { detail: { message: "Invalid composition_plan" } },
                    { status: 422 },
                );
            },
        );

        await expect(
            generateMusic({
                modelName: "elevenlabs/music-v2",
                prompt: "warm indie disco",
                compositionPlan: { chunks: "not a list" },
                referenceAudio: new File(["reference"], "reference.mp3", {
                    type: "audio/mpeg",
                }),
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({
            status: 422,
            billedUsage: { promptAudioSeconds: 12.5 },
        });
    });

    it.each(["compositionPlan", "conditioningRef"])(
        "rejects a %s too deep to send before paying for the reference upload",
        async (field) => {
            const fetchMock = vi.spyOn(globalThis, "fetch");
            let nested: Record<string, unknown> = {};
            for (let i = 0; i < 100_000; i++) nested = { 0: nested };

            await expect(
                generateMusic({
                    modelName: "elevenlabs/music-v2",
                    prompt: "warm indie disco",
                    [field]: nested,
                    referenceAudio: new File(["reference"], "reference.mp3", {
                        type: "audio/mpeg",
                    }),
                    apiKey: "test-eleven-key",
                    log,
                }),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("bills the paid reference upload when its response has no song_id", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                composition_plan: { chunks: [{ duration_ms: 12_500 }] },
            }),
        );

        await expect(
            generateMusic({
                modelName: "elevenlabs/music-v2",
                prompt: "warm indie disco",
                referenceAudio: new File(["reference"], "reference.mp3", {
                    type: "audio/mpeg",
                }),
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({
            status: 502,
            billedUsage: { promptAudioSeconds: 12.5 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("bills half the reference seconds when the upload is rejected as copyrighted", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json(
                {
                    detail: {
                        data: { reason: "copyrighted_material_detected" },
                    },
                },
                { status: 400 },
            ),
        );

        await expect(
            generateMusic({
                modelName: "elevenlabs/music-v2",
                prompt: "warm indie disco",
                referenceAudio: silentWav(12),
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({ billedUsage: { promptAudioSeconds: 6 } });
    });

    it("bills nothing when a compose request without a reference fails", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({ detail: "bad plan" }, { status: 422 }),
        );

        const error = await generateMusic({
            modelName: "elevenlabs/music-v2",
            prompt: "warm indie disco",
            compositionPlan: { chunks: "not a list" },
            apiKey: "test-eleven-key",
            log,
        }).catch((caught: unknown) => caught);

        expect(error).toMatchObject({ status: 422 });
        expect(
            (error as { billedUsage?: unknown }).billedUsage,
        ).toBeUndefined();
    });

    it.each([
        ["elevenlabs/music-v2", "music_v2"],
        ["elevenlabs/music-v2.5", "music_v2_5"],
    ] as const)(
        "forwards a %s composition plan for inpainting without a prompt body",
        async (modelName, modelId) => {
            const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(new Uint8Array([1, 2, 3, 4]), {
                    headers: { "content-type": "audio/mpeg" },
                }),
            );
            const compositionPlan = {
                chunks: [
                    {
                        song_id: "source-song",
                        range: { start_ms: 0, end_ms: 10000 },
                    },
                    {
                        text: "[Chorus]\nReplace this with brighter drums",
                        duration_ms: 8000,
                        positive_styles: ["bright drums", "same tempo"],
                        conditioning_ref: {
                            song_id: "source-song",
                            range: { start_ms: 10000, end_ms: 18000 },
                        },
                    },
                    {
                        song_id: "source-song",
                        range: { start_ms: 18000, end_ms: 30000 },
                    },
                ],
            };

            await generateMusic({
                modelName,
                prompt: "unused when composition_plan is provided",
                compositionPlan,
                storeForInpainting: true,
                apiKey: "test-eleven-key",
                log,
            });

            const request = new Request(
                fetchMock.mock.calls[0][0],
                fetchMock.mock.calls[0][1],
            );
            const body = (await request.json()) as Record<string, unknown>;
            expect(body).toEqual({
                model_id: modelId,
                composition_plan: compositionPlan,
                store_for_inpainting: true,
            });
            expect(body).not.toHaveProperty("prompt");
        },
    );
});

describe("ElevenLabs Music for a video", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const video = Uint8Array.from(atob(prunaSource), (c) => c.charCodeAt(0));
    const options = {
        modelName: "elevenlabs/music-v2.5",
        modelId: "music_v2_5",
        prompt: "calm piano",
        videoUrl: "https://example.com/clip.mp4",
        apiKey: "test-eleven-key",
    } as const;

    function mockVideo(output: BodyInit, headers: Record<string, string> = {}) {
        const uploads: FormData[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (new URL(request.url).hostname === "example.com") {
                    return new Response(video, {
                        headers: {
                            "content-type": "video/mp4",
                            "content-length": String(video.length),
                            ...headers,
                        },
                    });
                }
                expect(request.url).toBe(
                    "https://api.elevenlabs.io/v1/music/video-to-music?output_format=mp3_44100_192",
                );
                uploads.push(await request.formData());
                return new Response(output, {
                    headers: { "song-id": "video-song" },
                });
            },
        );
        return uploads;
    }

    it.each([
        ["elevenlabs/music-v2", "music_v2"],
        ["elevenlabs/music-v2.5", "music_v2_5"],
    ] as const)(
        "sends the video to %s and bills its seconds",
        async (modelName, modelId) => {
            // 10 seconds at 192 kbps plus the encoder's padding.
            const uploads = mockVideo(new Uint8Array(24_000 * 10.06));
            const response = await generateVideoMusic({
                ...options,
                modelName,
                modelId,
            });

            expect(uploads).toHaveLength(1);
            expect(uploads[0].get("model_id")).toBe(modelId);
            expect(uploads[0].get("description")).toBe("calm piano");
            const file = uploads[0].get("videos") as File;
            expect(new Uint8Array(await file.arrayBuffer())).toEqual(video);
            expect(
                response.headers.get("x-usage-completion-audio-seconds"),
            ).toBe("10");
            expect(response.headers.get("song-id")).toBe("video-song");
        },
    );

    it("bills the output when the URL served a longer video to ElevenLabs", async () => {
        mockVideo(new Uint8Array(24_000 * 30.1));
        const response = await generateVideoMusic(options);
        expect(
            Number(response.headers.get("x-usage-completion-audio-seconds")),
        ).toBeCloseTo(30, 6);
    });

    it("charges once when the finished music fails to download", async () => {
        mockVideo(
            new ReadableStream({
                start: (controller) =>
                    controller.error(new Error("Network connection lost.")),
            }),
        );
        await expect(generateVideoMusic(options)).rejects.toMatchObject({
            status: 502,
            billedUsage: { completionAudioSeconds: 10 },
        });
    });

    it("sends no complete upload when the URL breaks off", async () => {
        const uploads = mockVideo(new Uint8Array(1), {
            "content-length": String(video.length + 1),
        });
        await expect(generateVideoMusic(options)).rejects.toMatchObject({
            status: 502,
            message: expect.stringContaining("serves the complete file"),
        });
        expect(uploads).toHaveLength(0);
    });

    it.each([
        ["", "Content-Length header"],
        [String(50 * 1024 * 1024 + 1), "50 MB or smaller"],
    ])("refuses a video with Content-Length %j", async (length, message) => {
        const uploads = mockVideo(new Uint8Array(1), {
            "content-length": length,
        });
        await expect(generateVideoMusic(options)).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining(message),
        });
        expect(uploads).toHaveLength(0);
    });
});

fixtureTest(
    "rejects options the video endpoint cannot apply",
    async ({ paidApiKey }) => {
        for (const [option, message] of [
            [{ duration: 10 }, "duration cannot be combined"],
            [{ instrumental: true }, "instrumental cannot be combined"],
            [{ composition_plan: {} }, "composition_plan cannot be combined"],
            [{ response_format: "wav" }, "supports mp3 output only"],
        ] as const) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://staging.gen.pollinations.ai/v1/audio/speech",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${paidApiKey}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            model: "elevenlabs/music-v2.5",
                            input: "calm piano",
                            reference_video: "https://example.com/clip.mp4",
                            ...option,
                        }),
                    },
                ),
                withInlineGenerationCoordinator(
                    env as unknown as CloudflareBindings,
                ),
                ctx,
            );
            expect(response.status).toBe(400);
            await expect(response.json()).resolves.toMatchObject({
                error: { message: expect.stringContaining(message) },
            });
            await waitOnExecutionContext(ctx);
        }
    },
);
