import { afterEach, describe, expect, it, vi } from "vitest";
import { generateMusic } from "../src/routes/audio.ts";
import { silentWav } from "./helpers/silent-wav.ts";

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
                referenceAudio: silentWav(12),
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
                referenceAudio: silentWav(12),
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
                    referenceAudio: silentWav(12),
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
                referenceAudio: silentWav(12),
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({
            status: 502,
            billedUsage: { promptAudioSeconds: 12.5 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("refuses a reference with no readable duration before uploading it", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");

        await expect(
            generateMusic({
                modelName: "elevenlabs/music-v2",
                prompt: "warm indie disco",
                referenceAudio: new File(["not audio"], "reference.mp3", {
                    type: "audio/mpeg",
                }),
                apiKey: "test-eleven-key",
                log,
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchMock).not.toHaveBeenCalled();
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
