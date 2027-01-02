import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    createTestApiKey,
    test as fixtureTest,
} from "@shared/test/fixtures/index.ts";
import { createFetchMock } from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const sourceVideo = Uint8Array.from(atob(prunaSource), (c) => c.charCodeAt(0));

/** Silent 192 kbps MP3 frames, as ElevenLabs returns for a video. */
function mp3(seconds: number): Uint8Array<ArrayBuffer> {
    const frame = new Uint8Array(626);
    frame.set([0xff, 0xfb, 0xb0, 0x00]);
    const count = Math.ceil((seconds * 44_100) / 1152);
    const song = new Uint8Array(count * frame.length);
    for (let i = 0; i < count; i++) song.set(frame, i * frame.length);
    return song;
}

const brokenDownload = () =>
    new ReadableStream({
        start: (controller) =>
            controller.error(new Error("Network connection lost.")),
    });

/** Runs video requests through the real coordinator, wallet and Media storage. */
async function videoMusicSetup(
    packBalance: number,
    songs: (() => BodyInit | null)[],
    source: () => Response = () =>
        new Response(sourceVideo, {
            headers: { "content-length": String(sourceVideo.length) },
        }),
) {
    const tinybird = createMockTinybird();
    const uploads: FormData[] = [];
    let downloads = 0;
    const mocks = createFetchMock({
        tinybird,
        elevenlabs: {
            state: {},
            reset() {},
            handlerMap: {
                "example.com": async () => {
                    downloads++;
                    return source();
                },
                "api.elevenlabs.io": async (request) => {
                    expect(request.url).toBe(
                        "https://api.elevenlabs.io/v1/music/video-to-music?output_format=mp3_44100_192",
                    );
                    uploads.push(await request.formData());
                    return new Response(songs[uploads.length - 1](), {
                        headers: {
                            "content-type": "audio/mpeg",
                            "song-id": "video-song",
                        },
                    });
                },
            },
        },
    });
    await mocks.enable("elevenlabs", "tinybird");
    const { key, userId } = await createTestApiKey({ user: { packBalance } });
    // The coordinator's alarm reads its own bindings.
    const bindings = env as unknown as CloudflareBindings;
    bindings.ELEVENLABS_API_KEY = "not-a-secret-workers-test-only";
    const input = `calm piano ${crypto.randomUUID()}`;
    return {
        uploads,
        input,
        downloads: () => downloads,
        billed: () =>
            tinybird.state.events.filter((event) => event.isBilledUsage),
        balance: async () =>
            (await getUserBalance(drizzle(env.DB), userId)).packBalance,
        async post(model = "elevenlabs/music-v2.5") {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request("https://gen.pollinations.ai/v1/audio/speech", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        model,
                        input,
                        reference_video: "https://example.com/clip.mp4",
                    }),
                }),
                bindings,
                ctx,
            );
            const body = new Uint8Array(await response.arrayBuffer());
            await waitOnExecutionContext(ctx);
            return {
                status: response.status,
                headers: response.headers,
                body,
                text: new TextDecoder().decode(body),
            };
        },
    };
}

fixtureTest.for([
    ["elevenlabs/music-v2", "music_v2"],
    ["elevenlabs/music-v2.5", "music_v2_5"],
] as const)(
    "sends the measured copy of a video to %s and bills its seconds",
    async ([model, modelId]) => {
        const song = mp3(10);
        const run = await videoMusicSetup(1, [() => song]);
        const response = await run.post(model);

        expect(response.status).toBe(200);
        expect(response.body).toEqual(song);
        expect(response.headers.get("song-id")).toBe("video-song");
        // A second download could serve another video than the measured one.
        expect(run.downloads()).toBe(1);
        expect(run.uploads).toHaveLength(1);
        expect(run.uploads[0].get("model_id")).toBe(modelId);
        expect(run.uploads[0].get("description")).toBe(run.input);
        const file = run.uploads[0].get("videos") as File;
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(sourceVideo);
        // The alarm settles after it answers.
        await vi.waitFor(() => expect(run.billed()).toHaveLength(1));
        expect(run.billed()).toMatchObject([
            { tokenCountCompletionAudioSeconds: 10, totalPrice: 0.025 },
        ]);
        expect(await run.balance()).toBeCloseTo(0.975, 8);
    },
);

fixtureTest(
    "refuses a video the balance cannot cover before paying for it",
    async () => {
        // The 10-second video costs $0.025.
        const run = await videoMusicSetup(0.024, []);
        expect((await run.post()).status).toBe(402);
        expect(run.uploads).toHaveLength(0);
        expect(await run.balance()).toBe(0.024);
    },
);

fixtureTest(
    "charges once when a song's download fails and the caller retries",
    async () => {
        const song = mp3(10);
        const run = await videoMusicSetup(1, [brokenDownload, () => song]);

        const failed = await run.post();
        expect(failed.status).toBe(502);
        expect(failed.text).toContain("was not charged");
        expect(run.billed()).toHaveLength(0);
        expect(await run.balance()).toBe(1);

        const retry = await run.post();
        expect(retry.status).toBe(200);
        expect(retry.body).toEqual(song);
        // Served from the cache.
        expect((await run.post()).status).toBe(200);
        expect(run.uploads).toHaveLength(2);
        await vi.waitFor(() => expect(run.billed()).toHaveLength(1));
        expect(await run.balance()).toBeCloseTo(0.975, 8);
    },
);

fixtureTest.for<[string, () => BodyInit | null]>([
    ["an empty body", () => null],
    ["JSON", () => '{"status":"ok"}'],
    ["a song longer than the video", () => mp3(13)],
    ["a valid song shorter than the video", () => mp3(8)],
])("does not charge for %s in a 200", async ([, song]) => {
    const run = await videoMusicSetup(1, [song]);
    expect((await run.post()).status).toBe(502);
    expect(run.uploads).toHaveLength(1);
    expect(run.billed()).toHaveLength(0);
    expect(await run.balance()).toBe(1);
});

fixtureTest.for([
    ["breaks off", sourceVideo, String(sourceVideo.length + 1), "broke off"],
    ["has no Content-Length", sourceVideo, "", "Content-Length header"],
    [
        "is over 50 MB",
        sourceVideo,
        String(50 * 1024 * 1024 + 1),
        "50 MB or smaller",
    ],
    ["is not a video", new Uint8Array(64), "64", "Could not read the length"],
    [
        "hides a second video behind the first",
        new Uint8Array([...sourceVideo, ...sourceVideo]),
        String(sourceVideo.length * 2),
        "Could not read the length",
    ],
] as const)(
    "refuses a source that %s before paying for it",
    async ([, bytes, length, message]) => {
        const run = await videoMusicSetup(
            1,
            [],
            () =>
                new Response(bytes, { headers: { "content-length": length } }),
        );
        const response = await run.post();
        expect(response.status).toBe(400);
        expect(response.text).toContain(message);
        expect(run.uploads).toHaveLength(0);
        expect(await run.balance()).toBe(1);
    },
);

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
