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
            aspect_ratio: "16:9",
        });
        expect(calls[0].input).not.toHaveProperty("first_frame_image");
        expect(calls[0].input).not.toHaveProperty("seed");
        expect(calls[0].cancelAfter).toBe("15m");
        expect(result.mimeType).toBe("video/mp4");
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/happywan",
            usage: { completionVideoSeconds: 5 },
            pricingInput: { resolution: "480p" },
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
});


const FAL_STATUS_URL = "https://queue.fal.run/status/happywan-test";
const FAL_RESPONSE_URL = "https://queue.fal.run/response/happywan-test";

interface FalRoute {
    endpointId: string;
    body: Record<string, unknown>;
}

function mockFalFetch(opts: {
    routes: FalRoute[];
    unitPrice: number;
    units: number;
    duration: number;
}) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href.startsWith("https://api.fal.ai/v1/models/pricing")) {
                const endpointId =
                    new URL(href).searchParams.get("endpoint_id") ?? "";
                return new Response(
                    JSON.stringify({
                        prices: [
                            {
                                endpoint_id: endpointId,
                                unit_price: opts.unitPrice,
                                currency: "USD",
                            },
                        ],
                    }),
                    { status: 200 },
                );
            }
            if (href.startsWith("https://queue.fal.run/")) {
                const endpointId = href.slice("https://queue.fal.run/".length);
                if (init?.method === "POST") {
                    opts.routes.push({
                        endpointId,
                        body: JSON.parse(init?.body as string),
                    });
                    return new Response(
                        JSON.stringify({
                            status_url: FAL_STATUS_URL,
                            response_url: FAL_RESPONSE_URL,
                        }),
                        { status: 200 },
                    );
                }
                if (href === FAL_STATUS_URL) {
                    return new Response(
                        JSON.stringify({ status: "COMPLETED" }),
                        { status: 200 },
                    );
                }
                if (href === FAL_RESPONSE_URL) {
                    return new Response(
                        JSON.stringify({
                            video: { url: VIDEO_URL },
                            duration: opts.duration,
                        }),
                        {
                            status: 200,
                            headers: {
                                "x-fal-billable-units": String(opts.units),
                            },
                        },
                    );
                }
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
            return new Response("unexpected URL", { status: 404 });
        });
}

function setFalEnv() {
    syncImageEnv(
        { FAL_KEY: "fal-test-key" } as CloudflareBindings,
        ["FAL_KEY"],
    );
}

describe("happyWanVideoModel fal fallback", () => {
    it("bills the prime variant at fal's live charge, not the Standard base", async () => {
        setFalEnv();
        const routes: FalRoute[] = [];
        // fal reports 28 billable units and a live $0.068 unit price for the
        // prime endpoint, so its charge is 28 x $0.068 = $1.904. Converted
        // at the registry prime-1080p rate ($0.28/s) that is 6.8 billable
        // seconds and the caller pays exactly $1.904. The registry's prime
        // rates (0.068-0.28) must not be dead code on the fal route.
        mockFalFetch({ routes, unitPrice: 0.068, units: 28, duration: 10 });

        const result = await callHappyWanFalAPI(
            "a calm ocean at sunrise",
            {
                ...baseParams,
                model: "alibaba/happywan-prime:fal",
                resolution: "1080p",
            },
            "prime",
        );

        expect(routes).toHaveLength(1);
        expect(routes[0].endpointId).toBe(
            "alibaba/happy-wan/prime/text-to-video",
        );
        expect(routes[0].body).toMatchObject({
            prompt: "a calm ocean at sunrise",
            resolution: "1080p",
            duration: 5,
        });
        expect(
            result.trackingData.usage.completionVideoSeconds,
        ).toBeCloseTo(6.8, 6);
        expect(result.trackingData.providerBilling).toEqual({
            units: 28,
            unitCost: 0.068,
        });
        expect(result.trackingData.pricingInput).toEqual({
            resolution: "1080p",
        });
        expect(result.mimeType).toBe("video/mp4");
    });

    it("bills the standard variant at list when fal's live price is list", async () => {
        setFalEnv();
        const routes: FalRoute[] = [];
        // units x $0.05 at the 480p base rate: 10 seconds, unchanged parity
        // with the list-priced standard endpoints.
        mockFalFetch({ routes, unitPrice: 0.05, units: 10, duration: 10 });

        const result = await callHappyWanFalAPI(
            "a calm ocean at sunrise",
            { ...baseParams, model: "alibaba/happywan:fal" },
            "standard",
        );

        expect(routes[0].endpointId).toBe("alibaba/happy-wan/text-to-video");
        expect(
            result.trackingData.usage.completionVideoSeconds,
        ).toBeCloseTo(10, 6);
        expect(result.trackingData.providerBilling).toEqual({
            units: 10,
            unitCost: 0.05,
        });
    });

    it("bills a fal promotion at fal's live charge", async () => {
        setFalEnv();
        const routes: FalRoute[] = [];
        // The launch promotion halves the standard unit price to $0.025:
        // 10 units x $0.025 = $0.25, i.e. 5 seconds at the $0.05 list rate.
        // The caller pays the live charge, the avatar-6/flux-max convention.
        mockFalFetch({ routes, unitPrice: 0.025, units: 10, duration: 10 });

        const result = await callHappyWanFalAPI(
            "a calm ocean at sunrise",
            { ...baseParams, model: "alibaba/happywan:fal" },
            "standard",
        );

        expect(
            result.trackingData.usage.completionVideoSeconds,
        ).toBeCloseTo(5, 6);
        expect(result.trackingData.providerBilling).toEqual({
            units: 10,
            unitCost: 0.025,
        });
    });
});
