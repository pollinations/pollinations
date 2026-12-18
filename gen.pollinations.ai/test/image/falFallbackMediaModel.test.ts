import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FallbackAttempt, withModelFallback } from "../../src/fallback.ts";
import { createAndReturnVideo } from "../../src/image/createAndReturnVideos.ts";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callFalFallbackImage,
    callFalFallbackVideo,
    callMireloSfxAPI,
} from "../../src/image/models/falFallbackMediaModel.ts";
import { callFluxKleinAPI } from "../../src/image/models/fluxKleinModel.ts";
import { callMuseVideoVercelAPI } from "../../src/image/models/museVideoVercelModel.ts";
import {
    type ImageParams,
    pricingInputFromParams,
} from "../../src/image/params.ts";

const STATUS_URL = "https://queue.fal.run/requests/test/status";
const RESULT_URL = "https://queue.fal.run/requests/test";
const MEDIA_URL = "https://fal.media/output";
const MEDIA_BYTES = new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112]);
// PNG signature and IHDR of a 720x544 image: enough for readImageDimensions.
const PNG_720x544 = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
    0x44, 0x52, 0, 0, 0x02, 0xd0, 0, 0, 0x02, 0x20,
]);

const baseParams: ImageParams = {
    model: "bytedance/seedream-5.0-lite:fal",
    width: 1024,
    height: 1024,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: true,
};

function mockFal(
    output: Record<string, unknown>,
    status = 200,
    units = 1,
    unitPrice = 0.17,
) {
    const requests: { url: string; body?: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const href = typeof url === "string" ? url : url.toString();
        requests.push({
            url: href,
            body:
                typeof init?.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : undefined,
        });
        if (href === STATUS_URL) {
            return Response.json({ status: "COMPLETED" });
        }
        if (href.startsWith("https://api.fal.ai/v1/models/pricing")) {
            const endpoint_id = new URL(href).searchParams.get("endpoint_id");
            return Response.json({
                prices: [
                    { endpoint_id, unit_price: unitPrice, currency: "USD" },
                ],
            });
        }
        if (href === RESULT_URL) {
            return Response.json(output, {
                status,
                headers: { "x-fal-billable-units": String(units) },
            });
        }
        if (href === MEDIA_URL) {
            return new Response(MEDIA_BYTES, {
                headers: { "content-type": "video/mp4" },
            });
        }
        if (href.endsWith(".png")) {
            return new Response(PNG_720x544, {
                headers: { "content-type": "image/png" },
            });
        }
        return Response.json({
            request_id: "test",
            status_url: STATUS_URL,
            response_url: RESULT_URL,
        });
    });
    return requests;
}

beforeEach(() => {
    syncImageEnv(
        {
            FAL_KEY: "test-fal-key",
            REPLICATE_API_TOKEN: "test-replicate-key",
        } as CloudflareBindings,
        ["FAL_KEY", "REPLICATE_API_TOKEN"],
    );
    vi.useFakeTimers();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("Fal fallback media models", () => {
    it("falls back to fal for Kling Pro on Azure 503 at the existing paid price", async () => {
        syncImageEnv(
            {
                AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY: "test-azure-key",
            } as CloudflareBindings,
            ["AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY"],
        );
        const model = "kwaivgi/kling-v3.0-pro";
        const fallback = "kwaivgi/kling-v3.0-pro:fal";
        const primary = IMAGE_SERVICES[model];
        const backup = IMAGE_SERVICES[fallback];
        expect(primary).toMatchObject({
            paidOnly: true,
            provider: "azure",
            fallbacks: [fallback],
        });
        expect(backup).toMatchObject({
            paidOnly: true,
            provider: "fal",
            fallbackOnly: true,
        });

        const requests = mockFal({ video: { url: MEDIA_URL } }, 200, 3.6, 0.14);
        vi.mocked(fetch).mockImplementationOnce(async (input) => {
            expect(String(input)).toBe(
                "https://myceli-prod-img-2-eastus2.services.ai.azure.com/providers/falai/v1/kling/v3/pro/text-to-video",
            );
            return Response.json(
                { error: "Azure unavailable" },
                { status: 503 },
            );
        });

        const pending = withModelFallback(
            [
                { id: model, definition: primary },
                { id: fallback, definition: backup },
            ],
            ({ id }) =>
                createAndReturnVideo("a windmill", {
                    ...baseParams,
                    model: id as ImageParams["model"],
                    duration: 3,
                    resolution: "1080p",
                    aspectRatio: "16:9",
                }),
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const { result, index } = await pending;
        expect(index).toBe(1);
        expect(result.trackingData.actualModel).toBe(fallback);
        expect(
            requests.some(
                ({ url }) =>
                    url ===
                    "https://queue.fal.run/fal-ai/kling-video/v3/pro/text-to-video",
            ),
        ).toBe(true);
        const { usage } = result.trackingData;
        expect(
            calculateUsageBilling({ model, usage, servedBy: primary }),
        ).toMatchObject({
            price: { totalPrice: 0.504 },
            cost: { totalCost: expect.closeTo(0.5544, 8) },
        });
        expect(
            calculateUsageBilling({
                model,
                usage,
                servedBy: backup,
                quotedBy: primary,
            }),
        ).toMatchObject({
            price: { totalPrice: 0.504 },
            cost: { totalCost: expect.closeTo(0.504, 8) },
        });
    });

    it.each([
        [undefined, "16:9", false, 1024, 1024, 5, "16:9"],
        [10, "9:16", true, 1080, 720, 10, "3:2"],
        [15, "9:16", false, 1024, 1024, 15, "9:16"],
        [1, undefined, true, 1024, 1024, 1, "1:1"],
    ] as const)(
        "routes Grok duration %s through Fal with unchanged parameters",
        async (duration, aspectRatio, dimensionsExplicit, width, height, expectedDuration, expectedRatio) => {
            const requests = mockFal({
                video: {
                    url: MEDIA_URL,
                    duration: expectedDuration + 0.041667,
                },
            });
            const resultPromise = createAndReturnVideo("move", {
                ...baseParams,
                model: "x-ai/grok-imagine-video:fal",
                duration,
                aspectRatio,
                dimensionsExplicit,
                width,
                height,
                image: ["https://example.com/start.png"],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;
            expect(
                requests.find(
                    ({ url }) =>
                        url.includes("/image-to-video") &&
                        !url.includes("/pricing"),
                ),
            ).toEqual({
                url: "https://queue.fal.run/xai/grok-imagine-video/image-to-video",
                body: {
                    prompt: "move",
                    duration: expectedDuration,
                    resolution: "720p",
                    aspect_ratio: expectedRatio,
                    image_url: "https://example.com/start.png",
                    seed: 42,
                },
            });
            expect(result.trackingData).toEqual({
                actualModel: "x-ai/grok-imagine-video:fal",
                usage: {
                    promptImageTokens: 1,
                    completionVideoSeconds: expectedDuration + 0.041667,
                },
                providerBilling: { units: 1, unitCost: 0.17 },
            });
        },
    );

    it.each([
        [
            "charges a Grok video rejected after generation",
            {
                prompt: "move",
                duration: 5,
                resolution: "720p",
                aspect_ratio: "16:9",
                image_url: "https://example.com/start.png",
            },
            { promptImageTokens: 1, completionVideoSeconds: 5 },
        ],
        [
            "does not charge a Grok request rejected before generation",
            { text: ["move"], image_url: ["https://example.com/start.png"] },
            undefined,
        ],
    ])("%s", async (_, echoedInput, billedUsage) => {
        mockFal(
            {
                detail: [
                    {
                        loc: ["body"],
                        msg: "Content flagged by the content checker.",
                        type: "content_policy_violation",
                        input: echoedInput,
                    },
                ],
            },
            422,
        );
        const errorPromise = callFalFallbackVideo("move", {
            ...baseParams,
            model: "x-ai/grok-imagine-video:fal",
            duration: 5,
            image: ["https://example.com/start.png"],
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(5_000);
        const error = await errorPromise;

        expect(error).toBeInstanceOf(UpstreamError);
        expect(error).toMatchObject({ status: 422 });
        expect((error as UpstreamError).billedUsage).toEqual(billedUsage);
    });

    it("sends Seedream 5 through the exact Fal endpoint", async () => {
        const requests = mockFal({
            images: [{ url: MEDIA_URL, content_type: "image/jpeg" }],
        });
        const resultPromise = callFalFallbackImage("a blue circle", baseParams);
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(requests[0]).toEqual({
            url: "https://queue.fal.run/bytedance/seedream/v5/lite/text-to-image",
            body: {
                prompt: "a blue circle",
                image_size: { width: 1024, height: 1024 },
                num_images: 1,
                seed: 42,
            },
        });
        expect(result.trackingData).toEqual({
            actualModel: "bytedance/seedream-5.0-lite:fal",
            usage: { completionImageTokens: 1 },
        });
    });

    it("bills a Seedream 5 edit per output image, not per reference", async () => {
        const requests = mockFal({
            images: [{ url: MEDIA_URL, content_type: "image/jpeg" }],
        });
        const image = [
            "https://example.com/a.png",
            "https://example.com/b.png",
        ];
        const resultPromise = callFalFallbackImage("make it snow", {
            ...baseParams,
            image,
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(requests[0]).toMatchObject({
            url: "https://queue.fal.run/bytedance/seedream/v5/lite/edit",
            body: { image_urls: image },
        });
        expect(result.trackingData).toEqual({
            actualModel: "bytedance/seedream-5.0-lite:fal",
            usage: { completionImageTokens: 1 },
        });
    });

    it.each([
        [[], "meta/muse-image-2", {}],
        [
            ["https://example.com/a.png"],
            "meta/muse-image-2/edit",
            { image_urls: ["https://example.com/a.png"] },
        ],
    ] as const)(
        "sends Muse Image 2 with %j references to %s, without a seed",
        async (image, endpoint, extra) => {
            const requests = mockFal(
                { images: [{ url: MEDIA_URL, content_type: "image/png" }] },
                200,
                1,
                0.01,
            );
            const resultPromise = callFalFallbackImage("a poster", {
                ...baseParams,
                model: "meta/muse-image-2",
                width: 1536,
                height: 1024,
                image: [...image],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(
                requests.find(
                    (r) => r.url === `https://queue.fal.run/${endpoint}`,
                )?.body,
            ).toEqual({
                prompt: "a poster",
                ...extra,
                image_size: { width: 1536, height: 1024 },
                num_images: 1,
            });
            // Billed from fal's reported units at its live unit price.
            expect(result.trackingData).toEqual({
                actualModel: "meta/muse-image-2",
                usage: { completionImageTokens: 1 },
                providerBilling: { units: 1, unitCost: 0.01 },
            });
        },
    );

    it.each([
        [[], "fal-ai/flux-2/klein/4b", {}],
        [
            ["https://example.com/a.png"],
            "fal-ai/flux-2/klein/4b/edit",
            { image_urls: ["https://example.com/a.png"] },
        ],
    ] as const)(
        "sends Klein 4B with %j references to %s",
        async (image, endpoint, extra) => {
            const requests = mockFal({
                images: [{ url: MEDIA_URL, content_type: "image/png" }],
                has_nsfw_concepts: [false],
            });
            const resultPromise = callFalFallbackImage("a blue circle", {
                ...baseParams,
                model: "black-forest-labs/flux.2-klein-4b:fal",
                image: [...image],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(requests[0]).toEqual({
                url: `https://queue.fal.run/${endpoint}`,
                body: {
                    prompt: "a blue circle",
                    ...extra,
                    image_size: { width: 1024, height: 1024 },
                    num_images: 1,
                    seed: 42,
                },
            });
            expect(result.trackingData).toEqual({
                actualModel: "black-forest-labs/flux.2-klein-4b:fal",
                usage: { completionImageTokens: 1 },
            });
        },
    );

    it("serves Klein from fal when the Vast tunnel is unreachable", async () => {
        syncImageEnv(
            {
                FAL_KEY: "test-fal-key",
                KLEIN_URL: "https://klein.test",
            } as CloudflareBindings,
            ["FAL_KEY", "KLEIN_URL"],
        );
        mockFal({ images: [{ url: MEDIA_URL, content_type: "image/png" }] });
        vi.mocked(fetch).mockImplementationOnce(async (url) => {
            expect(url.toString()).toBe("https://klein.test/generate");
            return new Response("ProxyError: destination_unavailable", {
                status: 502,
            });
        });
        const model = "black-forest-labs/flux.2-klein-4b";
        const candidates = [model, ...IMAGE_SERVICES[model].fallbacks].map(
            (id) => ({
                id: id as ImageParams["model"],
                definition: IMAGE_SERVICES[id as keyof typeof IMAGE_SERVICES],
            }),
        );
        const pending = withModelFallback(candidates, ({ id }) =>
            id === model
                ? callFluxKleinAPI("a fox", { ...baseParams, model: id })
                : callFalFallbackImage("a fox", { ...baseParams, model: id }),
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const { result, index, candidate } = await pending;

        expect(index).toBe(1);
        expect(candidate.id).toBe("black-forest-labs/flux.2-klein-4b:fal");
        const billing = calculateUsageBilling({
            model,
            usage: result.trackingData.usage,
            servedBy: candidate.definition,
            quotedBy: IMAGE_SERVICES[model],
        });
        expect(billing.price.totalPrice).toBe(0.005);
    });

    it("rejects the black image fal returns for a flagged Klein output", async () => {
        const requests = mockFal({
            images: [{ url: MEDIA_URL, content_type: "image/png" }],
            has_nsfw_concepts: [true],
        });
        const errorPromise = callFalFallbackImage("a blue circle", {
            ...baseParams,
            model: "black-forest-labs/flux.2-klein-4b:fal",
        }).catch((error) => error);
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await errorPromise).toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
        });
        expect(requests.some(({ url }) => url === MEDIA_URL)).toBe(false);
    });

    it.each([
        [
            "x-ai/grok-imagine-video:fal",
            "xai/grok-imagine-video/text-to-video",
            { duration: 1, resolution: "720p", aspect_ratio: "1:1" },
        ],
        [
            "alibaba/wan-2.6:fal",
            "wan/v2.6/text-to-video",
            { duration: 10, resolution: "720p", aspect_ratio: "1:1" },
        ],
    ] as const)(
        "sends %s through its exact Fal endpoint",
        async (model, endpoint, input) => {
            const requests = mockFal({
                video: {
                    url: MEDIA_URL,
                    content_type: "video/mp4",
                    duration: input.duration,
                },
            });
            const resultPromise = callFalFallbackVideo("a blue circle", {
                ...baseParams,
                model,
                duration: input.duration,
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(
                requests.find(
                    ({ url }) => url === `https://queue.fal.run/${endpoint}`,
                ),
            ).toEqual({
                url: `https://queue.fal.run/${endpoint}`,
                body: { prompt: "a blue circle", ...input, seed: 42 },
            });
            expect(result.durationSeconds).toBe(input.duration);
            expect(result.trackingData.usage.completionVideoSeconds).toBe(
                input.duration,
            );
        },
    );

    it("sends Wan 2.2 text-to-video through Fal Turbo", async () => {
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = callFalFallbackVideo("a blue circle", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast",
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(requests[0]).toEqual({
            url: "https://queue.fal.run/fal-ai/wan/v2.2-a14b/text-to-video/turbo",
            body: {
                prompt: "a blue circle",
                resolution: "480p",
                aspect_ratio: "16:9",
                seed: 42,
            },
        });
        expect(result.durationSeconds).toBe(5);
        expect(result.trackingData.usage.completionVideoSeconds).toBe(5);
    });

    it("maps unsupported 4:3 input to a Wan 2.2 Turbo ratio", async () => {
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = callFalFallbackVideo("a blue circle", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast",
            width: 1024,
            height: 768,
            dimensionsExplicit: true,
        });
        await vi.advanceTimersByTimeAsync(5_000);
        await resultPromise;

        expect(requests[0].body?.aspect_ratio).toBe("1:1");
    });

    it.each([
        ["x-ai/grok-imagine-video-1.5:fal", "9:16", false, "9:16"],
        ["alibaba/wan-2.6:fal", "16:9", false, "16:9"],
        ["alibaba/wan-2.2-fast", "16:9", false, "16:9"],
        ["alibaba/wan-2.2-fast", "1:1", false, "1:1"],
        ["bytedance/seedance-1-pro-fast", "21:9", false, "21:9"],
        // Wan 2.2 Turbo has no 4:3, so the default 1024×1024 decides.
        ["alibaba/wan-2.2-fast", "4:3", false, "1:1"],
        // Explicit dimensions win over the requested ratio.
        ["alibaba/wan-2.6:fal", "16:9", true, "1:1"],
    ] as const)(
        "sends %s aspectRatio %s (explicit dimensions: %s) as %s",
        async (model, aspectRatio, dimensionsExplicit, expected) => {
            const requests = mockFal({ video: { url: MEDIA_URL } });
            const resultPromise = callFalFallbackVideo("a blue circle", {
                ...baseParams,
                model,
                aspectRatio,
                dimensionsExplicit,
            });
            await vi.advanceTimersByTimeAsync(5_000);
            await resultPromise;

            // Provider-priced routes look up fal's price before submitting.
            const submit = requests.find((request) => request.body);
            expect(submit?.body?.aspect_ratio).toBe(expected);
        },
    );

    it.each([
        [
            [],
            "heygen/heygen-video/text-to-video",
            { duration: 7, resolution: "768p", aspect_ratio: "21:9" },
        ],
        [
            ["https://example.com/start.png"],
            "heygen/heygen-video/image-to-video",
            {
                duration: 7,
                resolution: "768p",
                image_url: "https://example.com/start.png",
            },
        ],
    ] as const)(
        "bills HeyGen Video 1 (%j) from fal's units and live price",
        async (image, endpoint, input) => {
            const requests = mockFal({
                video: { url: MEDIA_URL, content_type: "video/mp4" },
            });
            const resultPromise = callFalFallbackVideo("a paper boat", {
                ...baseParams,
                model: "heygen/heygen-video-1",
                duration: 7,
                resolution: "768p",
                aspectRatio: "21:9",
                image: [...image],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(requests[0].url).toBe(
                `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`,
            );
            expect(requests[1]).toEqual({
                url: `https://queue.fal.run/${endpoint}`,
                body: { prompt: "a paper boat", ...input, seed: 42 },
            });
            expect(result.trackingData.providerBilling).toEqual({
                units: 1,
                unitCost: 0.17,
            });
        },
    );

    it("omits aspect ratio where Grok 1.5 image-to-video follows the source", async () => {
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = callFalFallbackVideo("move", {
            ...baseParams,
            model: "x-ai/grok-imagine-video-1.5:fal",
            duration: 5,
            resolution: "720p",
            image: ["https://example.com/input.png"],
        });
        await vi.advanceTimersByTimeAsync(5_000);
        await resultPromise;

        // providerPriced adds a /pricing probe before the submit, so select
        // the generation request itself (the filter the sibling tests use).
        expect(
            requests.find(
                ({ url }) =>
                    url.includes("/image-to-video") &&
                    !url.includes("/pricing"),
            )?.body,
        ).toEqual({
            prompt: "move",
            duration: 5,
            resolution: "720p",
            image_url: "https://example.com/input.png",
            seed: 42,
        });
    });

    it.each([
        [
            [],
            undefined,
            "fal-ai/kandinsky6-lite/text-to-video",
            { generate_audio: true, aspect_ratio: "1:1" },
        ],
        [
            [],
            "16:9",
            "fal-ai/kandinsky6-lite/text-to-video",
            { generate_audio: true, aspect_ratio: "16:9" },
        ],
        [
            ["https://example.com/start.png"],
            undefined,
            "fal-ai/kandinsky6-lite/image-to-video",
            {
                generate_audio: true,
                image_url: "https://example.com/start.png",
            },
        ],
    ] as const)(
        "bills Kandinsky 6.0 Lite (%j, %s) from fal's units and live price",
        async (image, ratio, endpoint, input) => {
            const requests = mockFal({
                video: { url: MEDIA_URL, content_type: "video/mp4" },
            });
            const resultPromise = callFalFallbackVideo("move", {
                ...baseParams,
                model: "kandinskylab/kandinsky-6.0-lite",
                aspectRatio: ratio,
                image: [...image],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(requests[0].url).toBe(
                `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`,
            );
            expect(requests[1]).toEqual({
                url: `https://queue.fal.run/${endpoint}`,
                body: { prompt: "move", ...input, seed: 42 },
            });
            expect(result.durationSeconds).toBe(5);
            expect(result.trackingData.providerBilling).toEqual({
                units: 1,
                unitCost: 0.17,
            });
        },
    );

    it.each([
        [undefined, 120],
        [8, 8],
    ] as const)(
        "adds Mirelo SFX 2.0 sound to the source video (duration %s) at fal's live price",
        async (duration, sentDuration) => {
            const requests = mockFal({
                video: [
                    {
                        url: MEDIA_URL,
                        content_type: "application/octet-stream",
                    },
                ],
            });
            const resultPromise = createAndReturnVideo("whoosh", {
                ...baseParams,
                model: "mirelo/sfx-2.0",
                duration,
                reference_videos: ["https://example.com/source.mp4"],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(requests[0].url).toBe(
                "https://api.fal.ai/v1/models/pricing?endpoint_id=mirelo-ai%2Fsfx2.0%2Fvideo-to-video",
            );
            expect(requests[1]).toEqual({
                url: "https://queue.fal.run/mirelo-ai/sfx2.0/video-to-video",
                body: {
                    video_url: "https://example.com/source.mp4",
                    text_prompt: "whoosh",
                    num_samples: 1,
                    duration: sentDuration,
                    seed: 42,
                },
            });
            expect(result.mimeType).toBe("video/mp4");
            expect(result.trackingData.usage).toEqual({
                completionVideoSeconds: 1,
            });
            expect(result.trackingData.providerBilling).toEqual({
                units: 1,
                unitCost: 0.17,
            });
        },
    );

    it.each([
        [[], []],
        [["https://example.com/a.mp4", "https://example.com/b.mp4"], []],
        [["https://example.com/a.mp4"], ["https://example.com/a.png"]],
    ])(
        "refuses Mirelo SFX 2.0 videos %j with images %j instead of dropping inputs",
        async (reference_videos, image) => {
            const fetch = vi.spyOn(globalThis, "fetch");
            await expect(
                callMireloSfxAPI("whoosh", {
                    ...baseParams,
                    model: "mirelo/sfx-2.0",
                    reference_videos,
                    image,
                }),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetch).not.toHaveBeenCalled();
        },
    );

    it("bills Seedance 1.0 Pro Fast from fal's units and live price", async () => {
        const endpoint = "fal-ai/bytedance/seedance/v1/pro/fast/text-to-video";
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = callFalFallbackVideo("a blue circle", {
            ...baseParams,
            model: "bytedance/seedance-1-pro-fast",
            duration: 5,
            resolution: "480p",
            aspectRatio: "21:9",
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(requests[0].url).toBe(
            `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`,
        );
        expect(requests[1]).toEqual({
            url: `https://queue.fal.run/${endpoint}`,
            body: {
                prompt: "a blue circle",
                duration: 5,
                resolution: "480p",
                aspect_ratio: "21:9",
                camera_fixed: false,
                seed: 42,
            },
        });
        expect(result.trackingData.providerBilling).toEqual({
            units: 1,
            unitCost: 0.17,
        });
    });

    it.each([
        [
            [],
            "meta/muse-video-2/text-to-video",
            { aspect_ratio: "21:9" },
            "21:9",
        ],
        [
            ["https://example.com/frame.png"],
            "meta/muse-video-2/image-to-video",
            { image_url: "https://example.com/frame.png" },
            undefined,
        ],
    ] as const)(
        "sends Muse Video 2 with frames %j to %s, billed from fal's units without a seed",
        async (image, endpoint, extra, aspectRatio) => {
            const requests = mockFal(
                { video: { url: MEDIA_URL, content_type: "video/mp4" } },
                200,
                12,
                0.08,
            );
            const resultPromise = callFalFallbackVideo("a blue circle", {
                ...baseParams,
                model: "meta/muse-video-2",
                duration: 12,
                aspectRatio,
                image: [...image],
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(
                requests.find(
                    (r) => r.url === `https://queue.fal.run/${endpoint}`,
                )?.body,
            ).toEqual({
                prompt: "a blue circle",
                duration: 12,
                resolution: "720p",
                ...extra,
            });
            expect(result.durationSeconds).toBe(12);
            expect(result.trackingData).toMatchObject({
                actualModel: "meta/muse-video-2",
                providerBilling: { units: 12, unitCost: 0.08 },
            });
        },
    );

    const SOURCE = "https://media.pollinations.ai/source.mp4";
    const REF_IMAGE = "https://media.pollinations.ai/ref.png";
    it.each([
        [
            "edit",
            { task_type: "edit", reference_videos: [SOURCE] },
            "meta/muse-video-2/video-to-video",
            { video_urls: [SOURCE] },
        ],
        [
            "extend",
            {
                task_type: "extend",
                duration: 8,
                reference_videos: [SOURCE],
                reference_images: [REF_IMAGE],
            },
            "meta/muse-video-2/continue-video",
            {
                video_url: SOURCE,
                duration: 8,
                reference_image_urls: [REF_IMAGE],
            },
        ],
        [
            "reference",
            {
                task_type: "reference",
                aspectRatio: "9:16",
                reference_images: [REF_IMAGE],
            },
            "meta/muse-video-2/reference-to-video",
            {
                duration: 5,
                aspect_ratio: "9:16",
                reference_image_urls: [REF_IMAGE],
            },
        ],
    ] as [string, Partial<ImageParams>, string, Record<string, unknown>][])(
        "sends Muse Video 2 task %s to its own fal endpoint at that endpoint's price",
        async (_task, extra, endpoint, body) => {
            const requests = mockFal(
                { video: { url: MEDIA_URL, content_type: "video/mp4" } },
                200,
                10,
                0.04,
            );
            const resultPromise = callFalFallbackVideo("make it rain", {
                ...baseParams,
                model: "meta/muse-video-2",
                ...extra,
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(
                new URL(requests[0].url).searchParams.get("endpoint_id"),
            ).toBe(endpoint);
            expect(requests[1]).toEqual({
                url: `https://queue.fal.run/${endpoint}`,
                body: { prompt: "make it rain", ...body },
            });
            expect(result.trackingData.providerBilling).toEqual({
                units: 10,
                unitCost: 0.04,
            });
        },
    );

    const SEEDANCE_26 = "bytedance/seedance-2.6";
    it.each([
        [
            "text",
            { aspectRatio: "21:9", duration: 12 },
            `${SEEDANCE_26}/text-to-video`,
            {
                duration: "12",
                resolution: "720p",
                generate_audio: true,
                aspect_ratio: "21:9",
            },
        ],
        [
            "start and end frames",
            {
                resolution: "1080p",
                audio: false,
                duration: 8,
                image: [
                    "https://example.com/start.png",
                    "https://example.com/end.png",
                ],
            },
            `${SEEDANCE_26}/image-to-video`,
            {
                duration: "8",
                resolution: "1080p",
                generate_audio: false,
                image_url: "https://example.com/start.png",
                end_image_url: "https://example.com/end.png",
            },
        ],
    ] as [string, Partial<ImageParams>, string, Record<string, unknown>][])(
        "sends Seedance 2.6 %s to %s without a seed, billed from fal's units",
        async (_name, extra, endpoint, body) => {
            const requests = mockFal(
                { video: { url: MEDIA_URL, content_type: "video/mp4" } },
                200,
                10,
                0.0226,
            );
            const resultPromise = callFalFallbackVideo("a blue circle", {
                ...baseParams,
                model: SEEDANCE_26,
                ...extra,
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(requests[1]).toEqual({
                url: `https://queue.fal.run/${endpoint}`,
                body: { prompt: "a blue circle", ...body },
            });
            expect(result.trackingData).toMatchObject({
                actualModel: SEEDANCE_26,
                providerBilling: { units: 10, unitCost: 0.0226 },
            });
        },
    );

    it.each([
        [
            "reference images",
            {
                task_type: "reference",
                aspectRatio: "9:16",
                reference_images: [REF_IMAGE],
            },
            {
                task: "reference",
                duration: "5",
                aspect_ratio: "9:16",
                image_urls: [REF_IMAGE],
            },
        ],
        [
            "an edit",
            { task_type: "edit", reference_videos: [SOURCE] },
            {
                task: "editing",
                duration: "auto",
                aspect_ratio: "auto",
                video_urls: [SOURCE],
            },
        ],
        [
            "an adaptive ratio",
            {
                aspectRatio: "adaptive",
                duration: 6,
                reference_images: [REF_IMAGE],
                reference_audios: ["https://example.com/voice.mp3"],
            },
            {
                duration: "6",
                aspect_ratio: "auto",
                image_urls: [REF_IMAGE],
                audio_urls: ["https://example.com/voice.mp3"],
            },
        ],
    ] as [string, Partial<ImageParams>, Record<string, unknown>][])(
        "sends Seedance 2.6 %s to the reference endpoint with the seed",
        async (_name, extra, body) => {
            const requests = mockFal(
                { video: { url: MEDIA_URL, content_type: "video/mp4" } },
                200,
                10,
                0.0226,
            );
            const resultPromise = callFalFallbackVideo("make it rain", {
                ...baseParams,
                model: SEEDANCE_26,
                ...extra,
            });
            await vi.advanceTimersByTimeAsync(5_000);
            const result = await resultPromise;

            expect(requests[1]).toEqual({
                url: `https://queue.fal.run/${SEEDANCE_26}/reference-to-video`,
                body: {
                    prompt: "make it rain",
                    resolution: "720p",
                    generate_audio: true,
                    seed: 42,
                    ...body,
                },
            });
            expect(result.trackingData.providerBilling).toEqual({
                units: 10,
                unitCost: 0.0226,
            });
        },
    );

    it("rejects Muse Video 2 extend with a second video", async () => {
        mockFal({});
        await expect(
            callFalFallbackVideo("more", {
                ...baseParams,
                model: "meta/muse-video-2",
                task_type: "extend",
                reference_videos: [SOURCE, SOURCE],
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("refuses task_type and reference media on the Vercel Muse route", async () => {
        await expect(
            callMuseVideoVercelAPI("edit this", {
                ...baseParams,
                model: "meta/muse-video-2:vercel",
                task_type: "edit",
                reference_videos: [SOURCE],
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("maps Wan 2.2 start and end frames to the Fal turbo endpoint with the start frame's ratio", async () => {
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = callFalFallbackVideo("move", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast",
            image: [
                "https://example.com/start.png",
                "https://example.com/end.png",
            ],
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        // Fal's "auto" rejects a 720x544 start frame, so the closest
        // supported ratio is sent instead.
        expect(requests[0].url).toBe("https://example.com/start.png");
        expect(requests[1]).toEqual({
            url: "https://queue.fal.run/fal-ai/wan/v2.2-a14b/image-to-video/turbo",
            body: {
                prompt: "move",
                resolution: "480p",
                end_image_url: "https://example.com/end.png",
                image_url: "https://example.com/start.png",
                aspect_ratio: "1:1",
                seed: 42,
            },
        });
        expect(result.durationSeconds).toBe(5);
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.2-fast",
            usage: { promptImageTokens: 2, completionVideoSeconds: 5 },
        });
    });

    it("sends a Wan 2.2 edit to fal video-to-video, billed from fal's units", async () => {
        const endpoint = "fal-ai/wan/v2.2-a14b/video-to-video";
        const requests = mockFal(
            { video: { url: MEDIA_URL, content_type: "video/mp4" } },
            200,
            2.53,
            0.08,
        );
        const resultPromise = callFalFallbackVideo("make it snow", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast",
            task_type: "edit",
            reference_videos: ["https://example.com/source.mp4"],
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(requests[0].url).toBe(
            `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(endpoint)}`,
        );
        expect(requests[1]).toEqual({
            url: `https://queue.fal.run/${endpoint}`,
            body: {
                prompt: "make it snow",
                video_url: "https://example.com/source.mp4",
                resolution: "480p",
                resample_fps: true,
                seed: 42,
            },
        });
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/wan-2.2-fast",
            usage: { completionVideoSeconds: 5 },
            providerBilling: { units: 2.53, unitCost: 0.08 },
        });
        const billed = calculateUsageBilling({
            model: "alibaba/wan-2.2-fast",
            usage: result.trackingData.usage,
            servedBy: IMAGE_SERVICES["alibaba/wan-2.2-fast"],
            input: {
                hasReferenceVideo: true,
                providerBilling: result.trackingData.providerBilling,
            },
        });
        expect(billed.costVariant).toBe("video_in");
        expect(billed.cost.totalCost).toBeCloseTo(0.2024);
    });

    it("routes the wan-2.2-fast base id to Fal turbo (Replicate isolated)", async () => {
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = createAndReturnVideo("a blue circle", {
            ...baseParams,
            model: "alibaba/wan-2.2-fast",
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(requests[0].url).toBe(
            "https://queue.fal.run/fal-ai/wan/v2.2-a14b/text-to-video/turbo",
        );
        expect(result.trackingData.actualModel).toBe("alibaba/wan-2.2-fast");
        expect(result.trackingData.usage.completionVideoSeconds).toBe(5);
    });
});

describe("Grok Replicate primary", () => {
    it("does not treat weighted Fal units as missing video duration", async () => {
        mockFal({ video: { url: MEDIA_URL } }, 200, 1.4, 0.05);
        const pending = callFalFallbackVideo("move", {
            ...baseParams,
            model: "x-ai/grok-imagine-video:fal",
            duration: 1,
        }).catch((error) => error);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await pending).toMatchObject({
            status: 502,
            message: expect.stringContaining("missing output video duration"),
        });
    });

    it.each(["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"] as const)(
        "preserves %s, the first frame and seed; bills reported seconds",
        async (aspectRatio) => {
            const requests: { input: Record<string, unknown> }[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (url, init) => {
                    if (url.toString() === MEDIA_URL)
                        return new Response(MEDIA_BYTES);
                    expect(url.toString()).toBe(
                        "https://api.replicate.com/v1/models/xai/grok-imagine-video/predictions",
                    );
                    expect(new Headers(init?.headers).get("Cancel-After")).toBe(
                        "30m",
                    );
                    requests.push(JSON.parse(init?.body as string));
                    return Response.json({
                        id: "grok",
                        status: "succeeded",
                        output: MEDIA_URL,
                        metrics: {
                            predict_time: 25,
                            video_output_duration_seconds: 1.042,
                        },
                    });
                },
            );
            const result = await createAndReturnVideo("move", {
                ...baseParams,
                model: "x-ai/grok-imagine-video",
                duration: 1,
                dimensionsExplicit: false,
                aspectRatio:
                    aspectRatio === "3:2" || aspectRatio === "2:3"
                        ? undefined
                        : aspectRatio,
                width: Number(aspectRatio.split(":")[0]) * 512,
                height: Number(aspectRatio.split(":")[1]) * 512,
                image: ["https://example.com/start.png"],
            });
            expect(requests[0].input).toEqual({
                prompt: "move",
                duration: 1,
                resolution: "720p",
                aspect_ratio: aspectRatio,
                image: "https://example.com/start.png",
                seed: 42,
            });
            expect(result.durationSeconds).toBe(1.042);
            const billing = calculateUsageBilling({
                model: "x-ai/grok-imagine-video",
                usage: result.trackingData.usage,
                servedBy: IMAGE_SERVICES["x-ai/grok-imagine-video"],
            });
            expect(billing.cost.totalCost).toBeCloseTo(0.07294, 12);
            expect(billing.price.totalPrice).toBe(0.07294);
        },
    );

    it.each([undefined, 0, -1, Number.NaN])(
        "rejects invalid duration metadata %s",
        async (seconds) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json({
                    id: "grok",
                    status: "succeeded",
                    output: MEDIA_URL,
                    metrics: {
                        predict_time: 25,
                        video_output_duration_seconds: seconds,
                    },
                }),
            );
            await expect(
                createAndReturnVideo("move", {
                    ...baseParams,
                    model: "x-ai/grok-imagine-video",
                    duration: 1,
                }),
            ).rejects.toMatchObject({ status: 502 });
        },
    );

    it("keeps Replicate failed predictions unbilled", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                id: "grok",
                status: "failed",
                error: "Content moderation rejected output",
            }),
        );
        const error = await createAndReturnVideo("move", {
            ...baseParams,
            model: "x-ai/grok-imagine-video",
        }).catch((error) => error);
        expect(error).toBeInstanceOf(UpstreamError);
        expect(error.billedUsage).toBeUndefined();
    });

    it("falls back to Fal and separates weighted cost from actual-duration price", async () => {
        mockFal(
            { video: { url: MEDIA_URL, duration: 1.041667 } },
            200,
            1.4,
            0.05,
        );
        vi.mocked(fetch).mockImplementationOnce(async (url) => {
            expect(url.toString()).toContain(
                "api.replicate.com/v1/models/xai/grok-imagine-video/predictions",
            );
            return Response.json(
                { detail: "temporarily unavailable" },
                { status: 503 },
            );
        });
        const candidates = [
            "x-ai/grok-imagine-video",
            ...IMAGE_SERVICES["x-ai/grok-imagine-video"].fallbacks,
        ].map((id) => ({
            id: id as ImageParams["model"],
            definition: IMAGE_SERVICES[id as keyof typeof IMAGE_SERVICES],
        }));
        const attempts: FallbackAttempt[] = [];
        const pending = withModelFallback(
            candidates,
            ({ id }) =>
                createAndReturnVideo("move", {
                    ...baseParams,
                    model: id,
                    duration: 1,
                    image: ["https://example.com/start.png"],
                }),
            attempts,
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const { result, index, candidate } = await pending;
        expect(index).toBe(1);
        expect(candidate.definition.provider).toBe("fal");
        expect(attempts.map(({ settled }) => settled)).toEqual([false, true]);
        expect(result.trackingData).toEqual({
            actualModel: "x-ai/grok-imagine-video:fal",
            usage: { promptImageTokens: 1, completionVideoSeconds: 1.041667 },
            providerBilling: { units: 1.4, unitCost: 0.05 },
        });
        const billing = calculateUsageBilling({
            model: "x-ai/grok-imagine-video",
            usage: result.trackingData.usage,
            servedBy: candidate.definition,
            quotedBy: IMAGE_SERVICES["x-ai/grok-imagine-video"],
            input: { providerBilling: result.trackingData.providerBilling },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.07, 12);
        expect(billing.price.totalPrice).toBe(0.07291669);
    });

    const SOURCE_URL = "https://media.example/source";
    const editParams: ImageParams = {
        ...baseParams,
        model: "x-ai/grok-imagine-video",
        duration: 5,
        task_type: "edit",
        reference_videos: [SOURCE_URL],
    };

    it("sends an edit's source video inline and bills its output at the edit rate", async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const href = url.toString();
            if (href === SOURCE_URL || href === MEDIA_URL) {
                return new Response(MEDIA_BYTES, {
                    headers: { "content-type": "video/mp4" },
                });
            }
            bodies.push(JSON.parse(init?.body as string));
            return Response.json({
                id: "grok",
                status: "succeeded",
                output: MEDIA_URL,
                metrics: {
                    predict_time: 32,
                    video_output_duration_seconds: 2.708333,
                },
            });
        });
        const result = await createAndReturnVideo("make it red", editParams);

        // Replicate refuses a video URL without a file extension; length,
        // shape and resolution follow the source.
        expect(bodies).toEqual([
            {
                input: {
                    prompt: "make it red",
                    video: `data:video/mp4;base64,${Buffer.from(MEDIA_BYTES).toString("base64")}`,
                },
            },
        ]);
        expect(result.durationSeconds).toBe(2.708333);
        expect(result.trackingData.usage).toEqual({
            completionVideoSeconds: 2.708333,
        });
        const billing = calculateUsageBilling({
            model: "x-ai/grok-imagine-video",
            usage: result.trackingData.usage,
            servedBy: IMAGE_SERVICES["x-ai/grok-imagine-video"],
            input: pricingInputFromParams(editParams),
        });
        expect(billing.costVariant).toBe("edit");
        expect(billing.price.totalPrice).toBeCloseTo(0.05 * 2.708333, 8);
    });

    it("refuses reference_videos without task_type=edit on either route", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const params = { ...editParams, task_type: undefined };
        for (const model of [
            "x-ai/grok-imagine-video",
            "x-ai/grok-imagine-video:fal",
        ] as const) {
            await expect(
                createAndReturnVideo("make it red", { ...params, model }),
            ).rejects.toMatchObject({ status: 400 });
        }
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("edits on fal's edit-video endpoint at its live price", async () => {
        const requests = mockFal(
            { video: { url: MEDIA_URL, duration: 2.708333 } },
            200,
            7.2,
            0.05,
        );
        const pending = createAndReturnVideo("make it red", {
            ...editParams,
            model: "x-ai/grok-imagine-video:fal",
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await pending;

        expect(
            requests
                .filter(({ url }) => url.includes("/v1/models/pricing"))
                .map(({ url }) => new URL(url).searchParams.get("endpoint_id")),
        ).toEqual(["xai/grok-imagine-video/edit-video"]);
        expect(
            requests.find(
                ({ url }) =>
                    url ===
                    "https://queue.fal.run/xai/grok-imagine-video/edit-video",
            )?.body,
        ).toEqual({ prompt: "make it red", video_url: SOURCE_URL });
        expect(result.trackingData).toEqual({
            actualModel: "x-ai/grok-imagine-video:fal",
            usage: { completionVideoSeconds: 2.708333 },
            providerBilling: { units: 7.2, unitCost: 0.05 },
        });
    });
});

// The grok 1.5 fal route must settle on fal's own receipt like its sibling
// x-ai/grok-imagine-video:fal (providerPriced): fal's weighted billable units
// at the endpoint's live price, not the requested duration re-priced through
// the registry sheet.
describe("grok video 1.5 fal settles on the fal receipt", () => {
    it("bills fal's reported billable units at the live unit price", async () => {
        const requests = mockFal({
            video: { url: MEDIA_URL, content_type: "video/mp4" },
        });
        const resultPromise = callFalFallbackVideo("move", {
            ...baseParams,
            model: "x-ai/grok-imagine-video-1.5:fal",
            duration: 5,
            resolution: "720p",
        });
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await resultPromise;

        expect(result.trackingData?.providerBilling).toEqual({
            units: 1,
            unitCost: 0.17,
        });
    });
});
