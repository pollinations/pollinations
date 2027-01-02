import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callHappyWanAPI,
    callHappyWanFalAPI,
} from "../../src/image/models/happyWanVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const REPLICATE_PREDICTIONS =
    /^https:\/\/api\.replicate\.com\/v1\/models\/(.+)\/predictions$/;
const VIDEO_URL = "https://video.example.com/happywan-output.mp4";
const INPUT_IMAGE_URL = "https://img.example.com/first-frame.png";
const LAST_IMAGE_URL = "https://img.example.com/last-frame.png";
const SOURCE_VIDEO_URL = "https://media.pollinations.ai/source.mp4";
const EXTRA_VIDEO_URL = "https://media.pollinations.ai/extra.mp4";
// PNG magic bytes so the frame download resolves to image/png.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

interface ReplicateCall {
    model: string;
    input: Record<string, unknown>;
    cancelAfter: string | null;
}

const baseParams: ImageParams = {
    model: "alibaba/happywan",
    width: 1280,
    height: 720,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    duration: 5,
};

function mockReplicateFetch(calls: ReplicateCall[]) {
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
                        id: "pred-happywan-test",
                        status: "succeeded",
                        output: body.input.first_frame_image
                            ? [VIDEO_URL]
                            : VIDEO_URL,
                        metrics: {
                            video_output_duration_seconds: 5,
                            resolution_target: body.input.resolution,
                        },
                    }),
                    { status: 200 },
                );
            }
            if (href === VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    status: 200,
                    headers: {
                        "Content-Type": "video/mp4",
                        "Content-Length": "4",
                    },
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

describe("happyWanVideoModel", () => {
    it("sends text-to-video to the standard model at 480p by default", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        const result = await callHappyWanAPI(
            "a calm ocean at sunrise",
            baseParams,
            "standard",
        );

        expect(calls).toHaveLength(1);
        expect(calls[0].model).toBe("alibaba/happywan");
        expect(calls[0].input).toMatchObject({
            prompt: "a calm ocean at sunrise",
            duration: 5,
            resolution: "480p",
            generate_audio: true,
        });
        // Default dimensions are not a request for a shape.
        expect(calls[0].input).not.toHaveProperty("aspect_ratio");
        expect(calls[0].input).not.toHaveProperty("first_frame_image");
        expect(calls[0].input).not.toHaveProperty("seed");
        expect(calls[0].cancelAfter).toBe("60m");
        expect(result.mimeType).toBe("video/mp4");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/happywan",
            usage: { completionVideoSeconds: 5 },
            pricingInput: { resolution: "480p" },
        });
        // The Replicate fallback costs list price; customers keep fal's quote.
        const billed = calculateUsageBilling({
            model: "alibaba/happywan",
            usage: result.trackingData.usage,
            servedBy: IMAGE_SERVICES["alibaba/happywan:replicate"],
            quotedBy: IMAGE_SERVICES["alibaba/happywan"],
            input: result.trackingData.pricingInput,
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.25, 9);
        expect(billed.price.totalPrice).toBeCloseTo(0.125, 9);
    });

    it("keeps the provider's charge on the error when the download fails", async () => {
        setReplicateEnv();
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
            REPLICATE_PREDICTIONS.test(String(url))
                ? Response.json({
                      id: "pred-happywan-test",
                      status: "succeeded",
                      output: VIDEO_URL,
                      metrics: {
                          video_output_duration_seconds: 5,
                          resolution_target: "480p",
                      },
                  })
                : new Response("gone", { status: 404 }),
        );

        await expect(
            callHappyWanAPI("a calm ocean", baseParams, "standard"),
        ).rejects.toMatchObject({
            absorbedUsage: { completionVideoSeconds: 5 },
            billedPricingInput: { resolution: "480p" },
        });
    });

    it("routes the prime variant to the prime model at the requested resolution", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        await callHappyWanAPI(
            "a calm ocean at sunrise",
            {
                ...baseParams,
                model: "alibaba/happywan-prime",
                resolution: "1080p",
            },
            "prime",
        );

        expect(calls[0].model).toBe("alibaba/happywan-prime");
        expect(calls[0].input.resolution).toBe("1080p");

        await callHappyWanAPI(
            "a calm ocean at sunrise",
            {
                ...baseParams,
                width: 720,
                height: 1280,
                dimensionsExplicit: true,
            },
            "standard",
        );
        expect(calls[1].input.aspect_ratio).toBe("9:16");
    });

    it("sends start and end frames as data URIs and rejects them with references", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        await callHappyWanAPI(
            "a door opening",
            {
                ...baseParams,
                image: [INPUT_IMAGE_URL, LAST_IMAGE_URL],
            },
            "standard",
        );

        expect(calls[0].input.first_frame_image).toMatch(
            /^data:image\/png;base64,/,
        );
        expect(calls[0].input.last_frame_image).toMatch(
            /^data:image\/png;base64,/,
        );

        await expect(
            callHappyWanAPI(
                "a door opening",
                {
                    ...baseParams,
                    image: [INPUT_IMAGE_URL],
                    reference_images: [
                        "https://media.pollinations.ai/style.png",
                    ],
                },
                "standard",
            ),
        ).rejects.toThrow(/cannot be combined/);
    });

    it("edits a reference video at its own length and shape", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);

        await callHappyWanAPI(
            "restyle as clay animation",
            {
                ...baseParams,
                model: "alibaba/happywan-prime",
                aspectRatio: "1:1",
                reference_videos: [SOURCE_VIDEO_URL],
                task_type: "edit",
            },
            "prime",
        );

        expect(calls[0].input).toMatchObject({
            task_type: "edit",
            duration: -1,
            aspect_ratio: "adaptive",
            reference_videos: [SOURCE_VIDEO_URL],
        });
    });

    it.each(["edit", "extend"] as const)(
        "sends %s to its own fal endpoint",
        async (task) => {
            syncImageEnv({ FAL_KEY: "fal-test-key" } as CloudflareBindings, [
                "FAL_KEY",
            ]);
            const endpoint = `alibaba/happy-wan/prime/${task}-video`;
            const submitted: { url: string; body: Record<string, unknown> }[] =
                [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (url, init) => {
                    const href = typeof url === "string" ? url : url.toString();
                    if (
                        href.startsWith("https://api.fal.ai/v1/models/pricing")
                    ) {
                        return Response.json({
                            prices: [
                                {
                                    endpoint_id: endpoint,
                                    unit_price: 0.025,
                                    currency: "USD",
                                },
                            ],
                        });
                    }
                    if (
                        href.startsWith("https://queue.fal.run/") &&
                        init?.method === "POST"
                    ) {
                        submitted.push({
                            url: href,
                            body: JSON.parse(init.body as string),
                        });
                        return Response.json({
                            status_url: "https://queue.fal.run/status",
                            response_url: "https://queue.fal.run/result",
                        });
                    }
                    if (href === "https://queue.fal.run/status") {
                        return Response.json({ status: "COMPLETED" });
                    }
                    if (href === "https://queue.fal.run/result") {
                        return Response.json(
                            { duration: 4.8, video: { url: VIDEO_URL } },
                            { headers: { "x-fal-billable-units": "6.8" } },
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

            const result = await callHappyWanFalAPI(
                "restyle as clay animation",
                {
                    ...baseParams,
                    model: "alibaba/happywan-prime",
                    duration: 8,
                    reference_videos: [SOURCE_VIDEO_URL, EXTRA_VIDEO_URL],
                    task_type: task,
                },
                "prime",
            );

            expect(submitted[0]?.url).toBe(`https://queue.fal.run/${endpoint}`);
            expect(submitted[0]?.body).toMatchObject({
                video_url: SOURCE_VIDEO_URL,
                reference_video_urls: [EXTRA_VIDEO_URL],
            });
            expect(submitted[0]?.body.duration).toBe(
                task === "extend" ? 8 : undefined,
            );
            expect(submitted[0]?.body).not.toHaveProperty("aspect_ratio");
            // 6.8 units are weighted by Prime 480p's 1.36x of Standard's rate.
            const { usage, providerBilling } = result.trackingData;
            expect(usage.completionVideoSeconds).toBeCloseTo(5, 9);
            expect(providerBilling).toEqual({ units: 6.8, unitCost: 0.025 });
            const model = "alibaba/happywan-prime";
            const billed = calculateUsageBilling({
                model,
                usage,
                servedBy: IMAGE_SERVICES[model],
                input: { resolution: "480p", providerBilling },
            });
            expect(billed.cost.totalCost).toBeCloseTo(0.17, 9);
            expect(billed.price.totalPrice).toBeCloseTo(0.17, 9);
        },
    );

    it("rejects image references on a Replicate extend before calling it", async () => {
        setReplicateEnv();
        const calls: ReplicateCall[] = [];
        mockReplicateFetch(calls);
        await expect(
            callHappyWanAPI(
                "continue the scene",
                {
                    ...baseParams,
                    reference_videos: [SOURCE_VIDEO_URL],
                    reference_audios: ["https://media.pollinations.ai/a.mp3"],
                    task_type: "extend",
                },
                "standard",
            ),
        ).rejects.toThrow(/only reference_videos/);
        expect(calls).toHaveLength(0);
    });

    it("rejects image references on a fal extend, which would drop them", async () => {
        syncImageEnv({ FAL_KEY: "fal-test-key" } as CloudflareBindings, [
            "FAL_KEY",
        ]);
        await expect(
            callHappyWanFalAPI(
                "continue the scene",
                {
                    ...baseParams,
                    reference_videos: [SOURCE_VIDEO_URL],
                    reference_images: ["https://media.pollinations.ai/a.png"],
                    task_type: "extend",
                },
                "standard",
            ),
        ).rejects.toThrow(/only reference_videos/);
    });
});
