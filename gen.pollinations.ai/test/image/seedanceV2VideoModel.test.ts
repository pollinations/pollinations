import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callSeedanceV2API } from "../../src/image/models/seedanceV2VideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const VIDEO_URL = "https://video.example.com/seedance.mp4";
const IMAGE_URLS = [
    "https://image.example.com/start.png",
    "https://image.example.com/end.png",
];
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const REFERENCE_MEDIA = {
    reference_images: ["https://media.example/reference,a.png"],
    reference_videos: ["https://media.example/motion.mp4"],
    reference_audios: ["https://media.example/voice.mp3"],
};

const baseParams: ImageParams = {
    model: "bytedance/seedance-2.0-mini",
    width: 1024,
    height: 768,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: IMAGE_URLS,
    transparent: false,
    reasoning: "balanced",
    audio: undefined, // Omitted by the caller: Seedance keeps its audio on.
    duration: 4,
    aspectRatio: "4:3",
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe("Seedance 2.0 family via Replicate", () => {
    it.each([
        ["bytedance/seedance-2.0", undefined, "720p", 15, 15],
        ["bytedance/seedance-2.0-mini", undefined, "720p", 10, 10],
        ["bytedance/seedance-2.0-mini", "480p", "480p", 4, 4],
        ["bytedance/seedance-2.0-fast", undefined, "480p", 5, 5],
    ] as const)(
        "routes %s resolution %s as %s and sends duration %s as %s",
        async (model, resolution, expectedResolution, duration, expectedDuration) => {
            syncImageEnv(
                {
                    REPLICATE_API_TOKEN: "replicate-test-key",
                } as CloudflareBindings,
                ["REPLICATE_API_TOKEN"],
            );
            const upstreamModel = model;
            const predictionUrl = `https://api.replicate.com/v1/models/${upstreamModel}/predictions`;
            const inputs: Record<string, unknown>[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (url, init) => {
                    const href = typeof url === "string" ? url : url.toString();
                    if (IMAGE_URLS.includes(href)) {
                        return new Response(PNG_BYTES, {
                            headers: { "Content-Type": "image/png" },
                        });
                    }
                    if (href === predictionUrl) {
                        inputs.push(
                            (
                                JSON.parse(init?.body as string) as {
                                    input: Record<string, unknown>;
                                }
                            ).input,
                        );
                        return new Response(
                            JSON.stringify({
                                id: `pred-${model}`,
                                status: "succeeded",
                                output: VIDEO_URL,
                                metrics: { video_output_duration_seconds: 4 },
                            }),
                            { status: 201 },
                        );
                    }
                    if (href === VIDEO_URL) {
                        return new Response(new Uint8Array([0, 0, 0, 24]), {
                            headers: { "Content-Type": "video/mp4" },
                        });
                    }
                    return new Response("unexpected URL", { status: 404 });
                },
            );

            const result = await callSeedanceV2API("a paper boat", {
                ...baseParams,
                model,
                resolution,
                duration,
            });

            expect(inputs).toEqual([
                {
                    prompt: "a paper boat",
                    duration: expectedDuration,
                    resolution: expectedResolution,
                    aspect_ratio: "4:3",
                    generate_audio: true,
                    seed: 42,
                    image: expect.stringMatching(/^data:image\/png;base64,/),
                    last_frame_image: expect.stringMatching(
                        /^data:image\/png;base64,/,
                    ),
                },
            ]);
            expect(result).toMatchObject({
                mimeType: "video/mp4",
                durationSeconds: 4,
                trackingData: {
                    actualModel: model,
                    usage: { completionVideoSeconds: 4 },
                },
            });
        },
    );

    it("forwards reference media URLs without downloading or logging them", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        const predictionUrl =
            "https://api.replicate.com/v1/models/bytedance/seedance-2.0/predictions";
        const inputs: Record<string, unknown>[] = [];
        let cancelAfter: string | null = null;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === predictionUrl) {
                cancelAfter = new Headers(init?.headers).get("Cancel-After");
                inputs.push(
                    (
                        JSON.parse(init?.body as string) as {
                            input: Record<string, unknown>;
                        }
                    ).input,
                );
                return new Response(
                    JSON.stringify({
                        id: "pred",
                        status: "succeeded",
                        output: VIDEO_URL,
                        metrics: { video_output_duration_seconds: 6 },
                    }),
                    { status: 201 },
                );
            }
            if (href === VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            return new Response("reference media must not be downloaded", {
                status: 500,
            });
        });

        await callSeedanceV2API("reference-driven clip", {
            ...baseParams,
            model: "bytedance/seedance-2.0",
            image: [],
            aspectRatio: undefined,
            duration: undefined,
            ...REFERENCE_MEDIA,
        });

        expect(inputs[0]).toMatchObject({
            ...REFERENCE_MEDIA,
            aspect_ratio: "adaptive",
            duration: -1,
        });
        // The reference video can set a 15-second output.
        expect(cancelAfter).toBe("14m");
    });

    it("takes the aspect ratio from an explicit width and height", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        const inputs: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            inputs.push(
                (
                    JSON.parse(init?.body as string) as {
                        input: Record<string, unknown>;
                    }
                ).input,
            );
            return new Response(
                JSON.stringify({
                    id: "pred",
                    status: "succeeded",
                    output: VIDEO_URL,
                    metrics: { video_output_duration_seconds: 4 },
                }),
                { status: 201 },
            );
        });
        const params: ImageParams = {
            ...baseParams,
            model: "bytedance/seedance-2.0",
            image: [],
            aspectRatio: undefined,
            width: 720,
            height: 1280,
        };

        await callSeedanceV2API("a skyscraper", {
            ...params,
            dimensionsExplicit: true,
        });
        await callSeedanceV2API("a skyscraper", params);
        await callSeedanceV2API("a skyscraper", {
            ...params,
            duration: undefined,
            reference_videos: REFERENCE_MEDIA.reference_videos,
        });
        await callSeedanceV2API("a skyscraper", {
            ...params,
            duration: 7,
            reference_videos: REFERENCE_MEDIA.reference_videos,
        });
        await callSeedanceV2API("a skyscraper", {
            ...params,
            aspectRatio: "adaptive",
            duration: 7,
            reference_videos: REFERENCE_MEDIA.reference_videos,
        });
        await callSeedanceV2API("a skyscraper", {
            ...params,
            dimensionsExplicit: true,
            duration: 7,
            reference_videos: REFERENCE_MEDIA.reference_videos,
        });
        await callSeedanceV2API("a skyscraper", {
            ...params,
            dimensionsExplicit: true,
            aspectRatio: "4:3",
            reference_videos: REFERENCE_MEDIA.reference_videos,
        });

        expect(inputs.map((input) => input.aspect_ratio)).toEqual([
            "9:16",
            "16:9",
            "adaptive",
            "16:9",
            "adaptive",
            "9:16",
            "4:3",
        ]);
        expect(inputs.map((input) => input.duration)).toEqual([
            4, 4, -1, 7, 7, 7, 4,
        ]);
    });
});
