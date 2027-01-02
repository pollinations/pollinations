import { env } from "cloudflare:test";
import type { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { syncImageEnvironment } from "../../src/image/handler.ts";
import {
    callFluxSchnellDeepInfraAPI,
    callPrunaEditAPI,
    callPrunaImageAPI,
    callPrunaImageEditAPI,
    callPrunaLipsyncAPI,
    callPrunaUpscaleTurboAPI,
    callPrunaVideoAPI,
} from "../../src/image/models/prunaModel.ts";
import type { ImageParams } from "../../src/image/params.ts";
import {
    prunaEditOverLimit,
    prunaSource,
} from "./fixtures/pruna-source-videos.ts";

interface ProviderRequest {
    url: string;
    body: Record<string, unknown>;
}

// PNG magic bytes — returned for any non-API fetch (user images + output
// delivery) so the real download→data-URI path runs and detectMimeType
// resolves to image/png.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

// Records DeepInfra and Replicate API calls; user-image and provider-output
// downloads return minimal image bytes.
function mockPrunaFetch(
    requests: ProviderRequest[],
    metrics: Record<string, unknown> = { predict_time: 1 },
    download = () => new Response(PNG_BYTES, { status: 200 }),
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            let hostname = "";
            try {
                hostname = new URL(href).hostname;
            } catch {
                hostname = "";
            }
            if (
                href === "https://example.com/in.mp4" ||
                href === "https://example.com/over-limit.mp4"
            ) {
                const clip = href.endsWith("/over-limit.mp4")
                    ? prunaEditOverLimit
                    : prunaSource;
                const bytes = Uint8Array.from(atob(clip), (c) =>
                    c.charCodeAt(0),
                );
                return new Response(bytes, {
                    headers: {
                        "Content-Type": "video/mp4",
                        "Content-Length": String(bytes.length),
                    },
                });
            }
            if (
                hostname !== "api.deepinfra.com" &&
                hostname !== "api.replicate.com"
            ) {
                return download();
            }
            const body = init?.body
                ? (JSON.parse(init.body as string) as Record<string, unknown>)
                : {};
            requests.push({ url: href, body });
            if (href.endsWith("/PrunaAI/p-video")) {
                expect(
                    new Headers(init?.headers).get("Authorization") ===
                        "Bearer test-team",
                ).toBe(true);
                return Response.json({
                    video_url: "https://example.com/out.mp4",
                    inference_status: { output_length: 5, cost: 0.2 },
                });
            }
            if (hostname === "api.deepinfra.com") {
                return new Response(
                    JSON.stringify({
                        images: ["data:image/png;base64,iVBORw0KGgo="],
                        inference_status: {
                            cost: href.endsWith("/PrunaAI/p-image-Edit")
                                ? 0.01
                                : 0.005,
                            runtime_ms: 1000,
                        },
                    }),
                    { status: 200 },
                );
            }
            return new Response(
                JSON.stringify({
                    id: "pred_pruna_test",
                    status: "succeeded",
                    output: "https://replicate.delivery/x/pruna-output.jpeg",
                    metrics,
                }),
                { status: 201 },
            );
        });
}

const baseParams: ImageParams = {
    model: "prunaai/p-image",
    width: 1024,
    height: 1024,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: false,
    duration: 0,
};

const inputOf = (req: ProviderRequest) =>
    new URL(req.url).hostname === "api.replicate.com"
        ? (req.body as { input: Record<string, unknown> }).input
        : req.body;

const DATA_URI = /^data:[^;]+;base64,/;

beforeEach(() => {
    syncImageEnvironment({
        ...env,
        DEEPINFRA_API_KEY: "test-deepinfra-key",
        DEEPINFRA_TEAM_API_KEY: "test-team",
        REPLICATE_API_TOKEN: "r8_test_token",
    } as CloudflareBindings);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("prunaModel - FLUX.1 Schnell on DeepInfra", () => {
    it("records DeepInfra's reported charge as the fallback cost", async () => {
        mockPrunaFetch([]);

        const result = await callFluxSchnellDeepInfraAPI("a red apple", {
            ...baseParams,
            model: "black-forest-labs/flux.1-schnell:deepinfra",
        });

        expect(result.trackingData).toMatchObject({
            actualModel: "black-forest-labs/flux.1-schnell:deepinfra",
            providerBilling: { units: 0.005, unitCost: 1 },
        });
    });

    it("fits the self-hosted worker's sizes into DeepInfra's 128-1920 px range", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);

        for (const [width, height] of [
            [2048, 2048],
            [2560, 1440],
            [112, 112],
            [1024, 768],
        ]) {
            await callFluxSchnellDeepInfraAPI("a red apple", {
                ...baseParams,
                width,
                height,
                model: "black-forest-labs/flux.1-schnell:deepinfra",
            });
        }

        expect(
            requests.map(inputOf).map(({ width, height }) => [width, height]),
        ).toEqual([
            [1024, 1024],
            [1365, 768],
            [128, 128],
            [1024, 768],
        ]);
    });
});

describe("prunaModel - p-image", () => {
    it("posts to prunaai/p-image with custom dimensions", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);

        const result = await callPrunaImageAPI("a red apple", baseParams);

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe(
            "https://api.deepinfra.com/v1/inference/PrunaAI/p-image",
        );
        const input = inputOf(requests[0]);
        expect(input.prompt).toBe("a red apple");
        expect(input.aspect_ratio).toBe("custom");
        expect(input.width).toBe(1024);
        expect(input.height).toBe(1024);
        expect(input.seed).toBe(42);
        expect(result.trackingData?.actualModel).toBe("prunaai/p-image");
    });
});

describe("prunaModel - p-image-edit", () => {
    it("rejects a request with no input image (400)", async () => {
        mockPrunaFetch([]);

        await expect(
            callPrunaImageEditAPI("make it green", {
                ...baseParams,
                image: [],
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("posts image references to PrunaAI/p-image-Edit", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);

        const result = await callPrunaImageEditAPI("make it green", {
            ...baseParams,
            image: ["https://example.com/apple.jpg"],
        });

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe(
            "https://api.deepinfra.com/v1/inference/PrunaAI/p-image-Edit",
        );
        const input = inputOf(requests[0]);
        expect(input.prompt).toBe("make it green");
        const images = input.images as string[];
        expect(images).toHaveLength(1);
        expect(images[0]).toBe("https://example.com/apple.jpg");
        expect(result.trackingData?.actualModel).toBe("prunaai/p-image-edit");
    });
});

describe("prunaModel - p-video", () => {
    it("posts a text-to-video request and bills the reported output duration", async () => {
        const requests: ProviderRequest[] = [];
        // Request 8s but Replicate reports a 5s output — billing must follow
        // the reported metric, not the request.
        mockPrunaFetch(requests, {
            predict_time: 6,
            video_output_duration_seconds: 5,
        });

        const result = await callPrunaVideoAPI("a butterfly on a flower", {
            ...baseParams,
            model: "prunaai/p-video:replicate",
            width: 1280,
            height: 720,
            duration: 8,
        });

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe(
            "https://api.replicate.com/v1/models/prunaai/p-video/predictions",
        );
        const input = inputOf(requests[0]);
        expect(input.prompt).toBe("a butterfly on a flower");
        expect(input.resolution).toBe("720p");
        expect(input.aspect_ratio).toBe("16:9");
        expect(input.duration).toBe(8);
        expect(input.image).toBeUndefined();
        expect(result.mimeType).toBe("video/mp4");
        expect(result.durationSeconds).toBe(5);
        expect(result.trackingData?.actualModel).toBe(
            "prunaai/p-video:replicate",
        );
        expect(result.trackingData?.usage?.completionVideoSeconds).toBe(5);
    });

    it("bills the measured DeepInfra duration at the explicit 1080p resolution", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests, {
            predict_time: 8,
            video_output_duration_seconds: 5,
        });

        // Resolution is explicit and independent of width/height.
        const result = await callPrunaVideoAPI("a butterfly on a flower", {
            ...baseParams,
            model: "prunaai/p-video",
            resolution: "1080p",
            width: 1280,
            height: 720,
            duration: 8,
        });

        expect(requests[0].url).toBe(
            "https://api.deepinfra.com/v1/inference/PrunaAI/p-video",
        );
        const input = inputOf(requests[0]);
        expect(input.resolution).toBe("1080p");
        expect(result.trackingData?.actualModel).toBe("prunaai/p-video");
        expect(result.trackingData?.usage?.completionVideoSeconds).toBe(5);
    });

    it("uses the requested aspect ratio over width/height", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);

        await callPrunaVideoAPI("a paper boat", {
            ...baseParams,
            model: "prunaai/p-video",
            width: 1024,
            height: 1024,
            aspectRatio: "9:16",
        });

        expect(inputOf(requests[0]).aspect_ratio).toBe("9:16");
    });

    it("uses the input image (data URI) for image-to-video", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);

        await callPrunaVideoAPI("animate this", {
            ...baseParams,
            model: "prunaai/p-video",
            image: ["https://example.com/frame.jpg"],
        });

        const input = inputOf(requests[0]);
        expect(input.image).toMatch(DATA_URI);
        // I2V derives dimensions from the image — no aspect_ratio sent.
        expect(input.aspect_ratio).toBeUndefined();
    });
});

describe("prunaModel - p-video-edit", () => {
    const editParams = {
        ...baseParams,
        model: "prunaai/p-video-edit",
        duration: undefined,
        audio: undefined,
        reference_videos: ["https://example.com/in.mp4"],
        reference_images: ["https://example.com/look.png"],
    } as ImageParams;

    it.each([
        ["medium", true, "low", undefined],
        ["high", false, "high", "full"],
    ])(
        "quality=%s sends draft=%s and bills Replicate's receipt",
        async (quality, draft, billedQuality, rateSheet) => {
            const requests: ProviderRequest[] = [];
            mockPrunaFetch(requests, {
                predict_time: 12,
                billing: { draft, video_output_duration_seconds: 3 },
            });

            const result = await callPrunaEditAPI("make the square red", {
                ...editParams,
                quality: quality as ImageParams["quality"],
            });

            expect(requests[0].url).toBe(
                "https://api.replicate.com/v1/models/prunaai/p-video-edit/predictions",
            );
            expect(inputOf(requests[0])).toEqual({
                video: "https://example.com/in.mp4",
                prompt: "make the square red",
                images: ["https://example.com/look.png"],
                draft,
                save_audio: true,
                enable_safety_filter: true,
                seed: 42,
            });
            expect(result.trackingData).toEqual({
                actualModel: "prunaai/p-video-edit",
                usage: { completionVideoSeconds: 3 },
                pricingInput: { quality: billedQuality },
            });
            expect(
                IMAGE_SERVICES["prunaai/p-video-edit"].selectCostVariant?.({
                    usage: {},
                    input: { quality: billedQuality },
                }),
            ).toBe(rateSheet);
        },
    );

    it("uses the measured length even when unreadable, without probing again", async () => {
        const fetches = vi.spyOn(globalThis, "fetch");
        for (const measured of [{ video: 16 }, {}]) {
            await expect(
                callPrunaEditAPI("edit", editParams, measured),
            ).rejects.toMatchObject({ status: 400 });
        }
        expect(fetches).not.toHaveBeenCalled();
    });

    it("rejects a source video over 15 seconds before submitting", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);
        await expect(
            callPrunaEditAPI("make it red", {
                ...editParams,
                reference_videos: ["https://example.com/over-limit.mp4"],
            }),
        ).rejects.toMatchObject({
            status: 400,
            message: "Source video must be 15 seconds or shorter.",
        });
        expect(requests).toHaveLength(0);
    });

    it("rejects a duration before submitting, since the source sets it", async () => {
        const requests: ProviderRequest[] = [];
        mockPrunaFetch(requests);
        await expect(
            callPrunaEditAPI("make it red", { ...editParams, duration: 5 }),
        ).rejects.toMatchObject({ status: 400 });
        expect(requests).toHaveLength(0);
    });
});

describe("prunaModel - output lost after a paid render", () => {
    const lostDownload = () => new Response("gone", { status: 404 });
    const billedUsageOf = (promise: Promise<unknown>, withInput = false) =>
        promise.then(
            () => undefined,
            ({ billedUsage, billedPricingInput }: UpstreamError) =>
                withInput
                    ? { usage: billedUsage, input: billedPricingInput }
                    : billedUsage,
        );

    it("charges p-video's reported seconds when the download fails", async () => {
        mockPrunaFetch(
            [],
            { predict_time: 6, video_output_duration_seconds: 5 },
            lostDownload,
        );
        const billed = await billedUsageOf(
            callPrunaVideoAPI("a butterfly", {
                ...baseParams,
                model: "prunaai/p-video:replicate",
                duration: 8,
            }),
        );
        expect(billed).toEqual({ completionVideoSeconds: 5 });
    });

    it("charges lip sync's reported seconds when the download fails", async () => {
        mockPrunaFetch(
            [],
            { predict_time: 9, video_output_duration_seconds: 7 },
            lostDownload,
        );
        const billed = await billedUsageOf(
            callPrunaLipsyncAPI({
                ...baseParams,
                model: "prunaai/p-video-2-pro-lipsync",
                duration: undefined,
                fps: undefined,
                audio: undefined,
                reference_videos: ["https://example.com/in.mp4"],
                reference_audios: ["https://example.com/in.mp3"],
            } as ImageParams),
        );
        expect(billed).toEqual({ completionVideoSeconds: 7 });
    });

    it("charges an upscale at the resolution Replicate rendered when its output has no content length", async () => {
        mockPrunaFetch([], {
            predict_time: 9,
            billing: {
                resolution_target: "4k",
                video_output_duration_seconds: 4,
            },
        });
        const billed = await billedUsageOf(
            callPrunaUpscaleTurboAPI({
                ...baseParams,
                model: "prunaai/p-video-upscale",
                duration: undefined,
                audio: undefined,
                resolution: "720p",
                reference_videos: ["https://example.com/in.mp4"],
            } as ImageParams),
            true,
        );
        expect(billed).toEqual({
            usage: { completionVideoSeconds: 4 },
            input: { resolution: "4k" },
        });
    });
});
