import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callWanAPI,
    callWanFastAPI,
    callWanProAPI,
} from "../../src/image/models/wanVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const REPLICATE_PREDICTIONS =
    /^https:\/\/api\.replicate\.com\/v1\/models\/(.+)\/predictions$/;
const VIDEO_URL = "https://video.example.com/wan-output.mp4";
const INPUT_IMAGE_URL = "https://img.example.com/first-frame.png";
const LAST_IMAGE_URL = "https://img.example.com/last-frame.png";
const REF_IMAGE_URL = "https://media.pollinations.ai/ref-style.png";
const REF_VIDEO_URL = "https://media.pollinations.ai/ref-motion.mp4";
// PNG magic bytes so downloadUserImage's detectMimeType resolves to image/png.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const EXPECTED_DATA_URI = /^data:image\/png;base64,/;

interface ReplicateCall {
    model: string;
    input: Record<string, unknown>;
    cancelAfter: string | null;
}

const baseParams: ImageParams = {
    model: "alibaba/wan-2.7",
    width: 1280,
    height: 720,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: true,
    duration: 5,
};

/**
 * Mock the Replicate predictions endpoint (Prefer: wait returns a terminal
 * status inline, so no polling). Captures each call's model slug + input.
 * `metricsDuration` is echoed as the reported output length; pass undefined to
 * exercise the requested-duration fallback (per-video models like wan-fast).
 * `video` replaces the downloaded output.
 */
function mockReplicateFetch(
    calls: ReplicateCall[],
    metricsDuration: number | undefined,
    video?: Response,
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            const m = href.match(REPLICATE_PREDICTIONS);
            if (m) {
                const body = JSON.parse(init?.body as string) as {
                    input: Record<string, unknown>;
                };
                calls.push({
                    model: m[1],
                    input: body.input,
                    cancelAfter: new Headers(init?.headers).get("Cancel-After"),
                });
                return new Response(
                    JSON.stringify({
                        id: "pred-wan-test",
                        status: "succeeded",
                        output: VIDEO_URL,
                        metrics:
                            metricsDuration === undefined
                                ? {}
                                : {
                                      video_output_duration_seconds:
                                          metricsDuration,
                                  },
                    }),
                    { status: 200 },
                );
            }
            if (href === VIDEO_URL) {
                if (video) return video;
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    status: 200,
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            if (href === INPUT_IMAGE_URL || href === LAST_IMAGE_URL) {
                return new Response(PNG_BYTES, {
                    status: 200,
                    headers: { "Content-Type": "image/png" },
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

function setReplicateEnv() {
    syncImageEnv(
        { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
        ["REPLICATE_API_TOKEN"],
    );
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("wanVideoModel billing usage", () => {
    it.each([undefined, "4"])(
        "streams before the download ends (length %s)",
        async (length) => {
            setReplicateEnv();
            let source!: ReadableStreamDefaultController<Uint8Array>;
            const video = new ReadableStream<Uint8Array>({
                start(controller) {
                    source = controller;
                    source.enqueue(Uint8Array.of(1, 2));
                },
            });
            mockReplicateFetch(
                [],
                7,
                new Response(video, {
                    headers: length ? { "content-length": length } : {},
                }),
            );
            const result = await callWanProAPI("a wave", baseParams);
            expect(result.length).toBe(length ? 4 : undefined);
            expect(result.trackingData.usage?.completionVideoSeconds).toBe(7);
            const reader = result.stream.getReader();
            expect((await reader.read()).value).toEqual(Uint8Array.of(1, 2));
            source.enqueue(Uint8Array.of(3, 4));
            source.close();
            expect((await reader.read()).value).toEqual(Uint8Array.of(3, 4));
            expect((await reader.read()).done).toBe(true);
        },
    );

    it("bills video seconds only (audio bundled) for wan-pro at locked 720p", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        const result = await callWanProAPI(
            "a calm ocean at sunrise",
            baseParams,
        );

        expect(calls).toHaveLength(1);
        expect(calls[0].model).toBe("wan-video/wan-2.7-t2v");
        expect(calls[0].input.resolution).toBe("720p");
        expect(calls[0].cancelAfter).toBe("60m");
        expect(result.mimeType).toBe("video/mp4");
        // No separate completionAudioSeconds — audio is bundled into the rate.
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.7",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("wan-pro passes an explicit 1080p resolution", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        const result = await callWanProAPI("a calm ocean at sunrise", {
            ...baseParams,
            resolution: "1080p",
        });

        expect(calls[0].model).toBe("wan-video/wan-2.7-t2v");
        expect(calls[0].input.resolution).toBe("1080p");
        expect(calls[0].cancelAfter).toBe("60m");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.7",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("bills video seconds only for wan 2.6", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        const result = await callWanAPI("a calm ocean at sunrise", {
            ...baseParams,
            model: "alibaba/wan-2.6",
            duration: 5,
        });

        expect(calls[0].model).toBe("wan-video/wan-2.6-t2v");
        // Landscape dims -> 720p landscape size.
        expect(calls[0].input.size).toBe("1280*720");
        expect(calls[0].input.duration).toBe(5);
        expect(calls[0].cancelAfter).toBe("60m");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.6",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("bills a flat 5s for wan-fast at locked 480p, even without a duration metric", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, undefined); // per-video model reports no metric

        const result = await callWanFastAPI("a calm ocean at sunrise", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast:replicate",
        });

        expect(calls[0].model).toBe("wan-video/wan-2.2-t2v-fast");
        expect(calls[0].input.resolution).toBe("480p");
        expect(calls[0].cancelAfter).toBe("60m");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.2-fast:replicate",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("uses the real cost selector for Wan 2.7 1080p T2V, I2V, and R2V", () => {
        const service = IMAGE_SERVICES["alibaba/wan-2.7"];
        const usage = { completionVideoSeconds: 5 };
        const bill = (hasImage: boolean, hasReferenceVideo = false) =>
            calculateUsageBilling({
                model: "alibaba/wan-2.7",
                usage,
                servedBy: service,
                input: {
                    resolution: "1080p",
                    hasImage,
                    hasReferenceVideo,
                },
            });

        const t2v = bill(false);
        const i2v = bill(true);
        const r2v = bill(false, true);

        expect(t2v.costVariant).toBe("1080p");
        expect(t2v.priceDefinition.completionVideoSeconds).toBe(0.1);
        expect(t2v.cost.totalCost).toBe(0.5);

        expect(i2v.costVariant).toBe("1080p_image");
        expect(i2v.priceDefinition.completionVideoSeconds).toBe(0.15);
        expect(i2v.cost.totalCost).toBe(0.75);

        expect(r2v.costVariant).toBe("1080p");
        expect(r2v.priceDefinition.completionVideoSeconds).toBe(0.1);
        expect(r2v.cost.totalCost).toBe(0.5);
    });
});

describe("wanVideoModel image-to-video routing", () => {
    it("wan i2v routes to wan-2.6-i2v and sends the start frame", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        await callWanAPI("a cat walking", {
            ...baseParams,
            model: "alibaba/wan-2.6",
            image: [INPUT_IMAGE_URL],
        });

        expect(calls[0].model).toBe("wan-video/wan-2.6-i2v");
        expect(calls[0].input.image as string).toMatch(EXPECTED_DATA_URI);
    });

    it("wan-pro maps two images to first_frame and last_frame", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        await callWanProAPI("a cat walking", {
            ...baseParams,
            image: [INPUT_IMAGE_URL, LAST_IMAGE_URL],
        });

        expect(calls[0].model).toBe("wan-video/wan-2.7-i2v");
        expect(calls[0].input.resolution).toBe("720p");
        expect(calls[0].cancelAfter).toBe("60m");
        expect(calls[0].input.first_frame as string).toMatch(EXPECTED_DATA_URI);
        expect(calls[0].input.last_frame as string).toMatch(EXPECTED_DATA_URI);
    });

    it("wan-pro 1080p i2v uses the shared prediction deadline", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        await callWanProAPI("a cat walking", {
            ...baseParams,
            resolution: "1080p",
            image: [INPUT_IMAGE_URL],
        });

        expect(calls[0].model).toBe("wan-video/wan-2.7-i2v");
        expect(calls[0].input.resolution).toBe("1080p");
        expect(calls[0].cancelAfter).toBe("60m");
        expect(calls[0].input.first_frame as string).toMatch(EXPECTED_DATA_URI);
    });

    it("wan-fast maps two images to image and last_image", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, undefined);

        await callWanFastAPI("a cat walking", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast:replicate",
            image: [INPUT_IMAGE_URL, LAST_IMAGE_URL],
        });

        expect(calls[0].model).toBe("wan-video/wan-2.2-i2v-fast");
        expect(calls[0].input.resolution).toBe("480p");
        expect(calls[0].input.image as string).toMatch(EXPECTED_DATA_URI);
        expect(calls[0].input.last_image as string).toMatch(EXPECTED_DATA_URI);
    });
});

describe("wanVideoModel reference-to-video routing", () => {
    it("wan-pro R2V routes to wan-2.7-r2v with reference_images", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 5);

        const result = await callWanProAPI("cinematic style", {
            ...baseParams,
            resolution: "1080p",
            reference_images: [REF_IMAGE_URL],
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].model).toBe("wan-video/wan-2.7-r2v");
        expect(calls[0].input.reference_images).toEqual([REF_IMAGE_URL]);
        expect(calls[0].input.resolution).toBe("1080p");
        expect(calls[0].input.duration).toBe(5);
        expect(calls[0].cancelAfter).toBe("60m");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.7",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("wan-pro R2V passes reference_videos alongside reference_images", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 7);

        const result = await callWanProAPI("match this motion", {
            ...baseParams,
            reference_images: [REF_IMAGE_URL],
            reference_videos: [REF_VIDEO_URL],
            duration: 7,
        });

        expect(calls[0].model).toBe("wan-video/wan-2.7-r2v");
        expect(calls[0].input.reference_images).toEqual([REF_IMAGE_URL]);
        expect(calls[0].input.reference_videos).toEqual([REF_VIDEO_URL]);
        expect(calls[0].input.duration).toBe(7);
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.7",
            usage: { completionVideoSeconds: 7 },
        });
    });

    it("wan-pro R2V rejects durations past its 10s ceiling", async () => {
        setReplicateEnv();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            callWanProAPI("cinematic style", {
                ...baseParams,
                reference_images: [REF_IMAGE_URL],
                duration: 15,
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("wan-pro rejects frame + reference combination with 400", async () => {
        setReplicateEnv();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            callWanProAPI("cinematic style", {
                ...baseParams,
                image: [INPUT_IMAGE_URL],
                reference_images: [REF_IMAGE_URL],
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});

describe("wanVideoModel task_type", () => {
    it("edit sends the source to wan-2.7-videoedit without a duration", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        // A live 3 s edit reported 6 billed seconds: source plus output.
        mockReplicateFetch(calls, 6);

        const result = await callWanProAPI("make it snow", {
            ...baseParams,
            task_type: "edit",
            reference_videos: [REF_VIDEO_URL],
            reference_images: [REF_IMAGE_URL],
        });

        expect(calls[0].model).toBe("wan-video/wan-2.7-videoedit");
        expect(calls[0].input).toEqual({
            prompt: "make it snow",
            video: REF_VIDEO_URL,
            resolution: "720p",
            reference_image: REF_IMAGE_URL,
            seed: 42,
        });
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.7",
            usage: { completionVideoSeconds: 6 },
        });
    });

    it("refuses to bill an edit whose receipt has no output length", async () => {
        setReplicateEnv();
        mockReplicateFetch([], undefined);
        await expect(
            callWanProAPI("make it snow", {
                ...baseParams,
                task_type: "edit",
                reference_videos: [REF_VIDEO_URL],
            }),
        ).rejects.toThrow(/no output length/);
    });

    it("extend continues the source on wan-2.7-i2v at the I2V rate", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls, 8);

        const result = await callWanProAPI("keep walking", {
            ...baseParams,
            resolution: "1080p",
            duration: 8,
            task_type: "extend",
            reference_videos: [REF_VIDEO_URL],
        });

        expect(calls[0].model).toBe("wan-video/wan-2.7-i2v");
        expect(calls[0].input).toEqual({
            prompt: "keep walking",
            first_clip: REF_VIDEO_URL,
            resolution: "1080p",
            duration: 8,
            seed: 42,
        });
        const billed = calculateUsageBilling({
            model: "alibaba/wan-2.7",
            usage: result.trackingData.usage ?? {},
            servedBy: IMAGE_SERVICES["alibaba/wan-2.7"],
            input: {
                resolution: "1080p",
                hasReferenceVideo: true,
                ...result.trackingData.pricingInput,
            },
        });
        expect(billed.costVariant).toBe("1080p_image");
        expect(billed.cost.totalCost).toBeCloseTo(1.2);
    });

    it.each([
        ["edit", { reference_videos: [REF_VIDEO_URL, REF_VIDEO_URL] }],
        [
            "edit",
            {
                reference_videos: [REF_VIDEO_URL],
                reference_images: [REF_IMAGE_URL, REF_IMAGE_URL],
            },
        ],
        [
            "extend",
            {
                reference_videos: [REF_VIDEO_URL],
                reference_images: [REF_IMAGE_URL],
            },
        ],
    ] as const)(
        "%s rejects references it would drop: %j",
        async (task_type, refs) => {
            setReplicateEnv();
            const fetchSpy = vi.spyOn(globalThis, "fetch");

            await expect(
                callWanProAPI("x", {
                    ...baseParams,
                    task_type,
                    ...refs,
                    reference_videos: [...refs.reference_videos],
                    reference_images:
                        "reference_images" in refs
                            ? [...refs.reference_images]
                            : undefined,
                }),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetchSpy).not.toHaveBeenCalled();
        },
    );

    it("Wan 2.2 on Replicate refuses an edit instead of dropping the source", async () => {
        setReplicateEnv();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            callWanFastAPI("x", {
                ...baseParams,
                model: "alibaba/wan-2.2-fast:replicate",
                task_type: "edit",
                reference_videos: [REF_VIDEO_URL],
            }),
        ).rejects.toMatchObject({
            status: 400,
            message: expect.stringMatching(/task_type=edit/),
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
