import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callKlingVideoAPI } from "../../src/image/models/klingVideoModel.ts";
import { callLtxVideo } from "../../src/image/models/ltxVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const TEXT_ENDPOINT =
    "https://queue.fal.run/fal-ai/kling-video/v3/standard/text-to-video";
const IMAGE_ENDPOINT =
    "https://queue.fal.run/fal-ai/kling-video/v3/standard/image-to-video";
const FLASH_TEXT_ENDPOINT =
    "https://queue.fal.run/fal-ai/kling-video/v4/flash/text-to-video";
const FLASH_IMAGE_ENDPOINT =
    "https://queue.fal.run/fal-ai/kling-video/v4/flash/image-to-video";
const STATUS_URL =
    "https://queue.fal.run/fal-ai/kling-video/requests/test/status";
const RESULT_URL = "https://queue.fal.run/fal-ai/kling-video/requests/test";
const VIDEO_URL = "https://fal.media/kling-test.mp4";
const VIDEO_BYTES = new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112]);
const PRICING_API = "https://api.fal.ai/v1/models/pricing";
// fal's published unit price per endpoint id, as the pricing API serves it.
// These are the fal-direct legs' live prices the settlement must read.
type Pricing = Record<string, number>;
const DEFAULT_PRICING: Pricing = {
    "fal-ai/kling-video/v3/standard/text-to-video": 0.14,
    "fal-ai/kling-video/v3/standard/image-to-video": 0.14,
    "fal-ai/kling-video/v4/flash/text-to-video": 0.094,
    "fal-ai/kling-video/v4/flash/image-to-video": 0.094,
};

const baseParams: ImageParams = {
    model: "kwaivgi/kling-v3.0-std",
    width: 1280,
    height: 720,
    dimensionsExplicit: true,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: false,
    duration: 5,
};

type ProviderRequest = {
    url: string;
    body?: Record<string, unknown>;
};

function mockKlingFetch(
    requests: ProviderRequest[],
    status: "COMPLETED" | "FAILED" = "COMPLETED",
    billableUnits: string | null = "1.8",
    statusFailures = 0,
    pricing: Pricing = DEFAULT_PRICING,
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            requests.push({
                url: href,
                body: init?.body
                    ? (JSON.parse(init.body as string) as Record<
                          string,
                          unknown
                      >)
                    : undefined,
            });
            if (href.startsWith(PRICING_API)) {
                const endpointId =
                    new URL(href).searchParams.get("endpoint_id") ?? "";
                const unitPrice = pricing[endpointId];
                if (unitPrice === undefined)
                    return new Response("unknown endpoint", { status: 404 });
                return Response.json({
                    prices: [
                        {
                            endpoint_id: endpointId,
                            unit_price: unitPrice,
                            currency: "USD",
                        },
                    ],
                });
            }
            if (
                href === TEXT_ENDPOINT ||
                href === IMAGE_ENDPOINT ||
                href === FLASH_TEXT_ENDPOINT ||
                href === FLASH_IMAGE_ENDPOINT
            ) {
                return Response.json({
                    status_url: STATUS_URL,
                    response_url: RESULT_URL,
                });
            }
            if (href === STATUS_URL) {
                if (statusFailures-- > 0)
                    throw new TypeError("Network connection lost.");
                return Response.json({
                    status,
                    error: "provider rejected prompt",
                });
            }
            if (href === RESULT_URL) {
                return Response.json(
                    {
                        video: { url: VIDEO_URL, content_type: "video/mp4" },
                    },
                    {
                        headers:
                            billableUnits === null
                                ? {}
                                : { "x-fal-billable-units": billableUnits },
                    },
                );
            }
            if (href === VIDEO_URL) {
                return new Response(VIDEO_BYTES, {
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

beforeEach(() => {
    syncImageEnv({ FAL_KEY: "test-fal-key" } as CloudflareBindings, [
        "FAL_KEY",
    ]);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("callKlingVideoAPI", () => {
    it("routes text-to-video with the aspect ratio and bills provider-reported seconds", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests);

        const result = await callKlingVideoAPI("a slow dolly shot", {
            ...baseParams,
            width: 720,
            height: 1280,
            audio: false,
            duration: 3,
        });

        const submission = requests.find((r) => r.url === TEXT_ENDPOINT);
        expect(submission).toMatchObject({
            url: TEXT_ENDPOINT,
            body: {
                prompt: "a slow dolly shot",
                duration: "3",
                aspect_ratio: "9:16",
                generate_audio: false,
                seed: 42,
            },
        });
        expect(result.durationSeconds).toBe(3);
        expect(result.trackingData).toEqual({
            actualModel: "kwaivgi/kling-v3.0-std",
            usage: { completionVideoSeconds: 3 },
        });
    });

    it("routes Kling 4.0 Flash text-to-video and bills provider units", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "5");

        const result = await callKlingVideoAPI(
            "a drone flyover of misty mountains",
            {
                ...baseParams,
                model: "kwaivgi/kling-v4.0-flash",
                duration: 5,
                aspectRatio: "21:9",
                audio: false,
            },
            "kwaivgi/kling-v4.0-flash",
        );

        expect(
            requests.find((r) => r.url === FLASH_TEXT_ENDPOINT),
        ).toMatchObject({
            url: FLASH_TEXT_ENDPOINT,
            body: {
                prompt: "a drone flyover of misty mountains",
                duration: 5,
                aspect_ratio: "21:9",
            },
        });
        expect(result.durationSeconds).toBe(5);
        expect(result.trackingData).toEqual({
            actualModel: "kwaivgi/kling-v4.0-flash",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("routes Kling 4.0 Flash image-to-video without end frame", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "4");

        const result = await callKlingVideoAPI(
            "bring this portrait to life",
            {
                ...baseParams,
                model: "kwaivgi/kling-v4.0-flash",
                image: [
                    "https://example.com/first.png",
                    "https://example.com/second.png",
                ],
                duration: 4,
                audio: true,
            },
            "kwaivgi/kling-v4.0-flash",
        );

        expect(
            requests.find((r) => r.url === FLASH_IMAGE_ENDPOINT),
        ).toMatchObject({
            url: FLASH_IMAGE_ENDPOINT,
            body: {
                prompt: "bring this portrait to life",
                start_image_url: "https://example.com/first.png",
                duration: 4,
            },
        });
        expect(result.durationSeconds).toBe(4);
        expect(result.trackingData).toEqual({
            actualModel: "kwaivgi/kling-v4.0-flash",
            usage: { completionVideoSeconds: 4 },
        });
    });

    it.each([
        [
            "kwaivgi/kling-v3.0-pro:azure",
            "Fal-Kling-V3-Pro",
            "kling/v3/pro",
            "image-to-video",
        ],
        [
            "lightricks/ltx-2.5-pro:azure",
            "Fal-LTX-2.5-Pro",
            "lightricks/ltx-2.5",
            "image-to-video/pro",
        ],
    ] as const)(
        "submits and retrieves the Azure queue for %s",
        async (model, deployment, queue, operation) => {
            syncImageEnv(
                {
                    AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY: "test-key",
                } as CloudflareBindings,
                ["AZURE_MYCELI_PROD_IMG_2_EASTUS2_API_KEY"],
            );
            const origin =
                "https://myceli-prod-img-2-eastus2.services.ai.azure.com";
            const base = `${origin}/providers/falai/v1/${queue}`;
            const kling = model === "kwaivgi/kling-v3.0-pro:azure";
            const output = kling ? VIDEO_URL : `${origin}/file/test.mp4`;
            const inference = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValueOnce(Response.json({ request_id: "test" }))
                .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
                .mockResolvedValueOnce(
                    Response.json({ video: { url: output } }),
                )
                .mockResolvedValueOnce(new Response(VIDEO_BYTES));
            const frames = [
                "https://example.com/start.png",
                "https://example.com/end.png",
            ];
            const params = {
                ...baseParams,
                model,
                image: frames,
                audio: true,
                duration: 3,
            };
            const result = kling
                ? await callKlingVideoAPI("animate both frames", params, model)
                : await callLtxVideo("animate both frames", params);
            const calls = inference.mock.calls;
            expect(calls.map(([url]) => url)).toEqual([
                `${base}/${operation}`,
                `${base}/requests/test/status`,
                `${base}/requests/test`,
                output,
            ]);
            expect(JSON.parse(calls[0][1]?.body as string)).toMatchObject({
                model: deployment,
                generate_audio: true,
                [kling ? "start_image_url" : "image_url"]: frames[0],
                end_image_url: frames[1],
            });
            for (const [url, init] of calls) {
                if (new URL(String(url)).origin === origin) {
                    expect(init?.redirect).toBe("manual");
                    expect(new Headers(init?.headers).get("api-key")).toBe(
                        "test-key",
                    );
                } else
                    expect(new Headers(init?.headers).has("api-key")).toBe(
                        false,
                    );
            }
            expect(result.trackingData?.usage).toEqual({
                completionVideoSeconds: 3,
                ...(kling ? { completionAudioSeconds: 3 } : {}),
            });
        },
    );

    it("honors explicit aspectRatio when dimensions default to square", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests);
        await callKlingVideoAPI("landscape scene", {
            ...baseParams,
            width: 1024,
            height: 1024,
            dimensionsExplicit: false,
            aspectRatio: "16:9",
        });
        const submission = requests.find((r) => r.url === TEXT_ENDPOINT);
        expect(submission?.body?.aspect_ratio).toBe("16:9");
    });

    it("rejects unsupported explicit text aspect ratios before submission", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            callKlingVideoAPI("scene", {
                ...baseParams,
                aspectRatio: "4:3",
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("bills video and audio seconds separately when audio is on", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "2.7");

        const result = await callKlingVideoAPI("a quiet scene", {
            ...baseParams,
            audio: true,
            duration: 3,
        });

        expect(
            requests.find((r) => r.url === TEXT_ENDPOINT)?.body,
        ).toMatchObject({
            duration: "3",
            generate_audio: true,
        });
        expect(result.trackingData?.usage).toEqual({
            completionVideoSeconds: 3,
            completionAudioSeconds: 3,
        });
    });

    it("routes image-to-video with start and end frames and omits aspect_ratio", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests);

        await callKlingVideoAPI("animate these frames", {
            ...baseParams,
            image: [
                "https://example.com/start.png",
                "https://example.com/end.png",
            ],
        });

        expect(requests.find((r) => r.url === IMAGE_ENDPOINT)).toMatchObject({
            url: IMAGE_ENDPOINT,
            body: {
                start_image_url: "https://example.com/start.png",
                end_image_url: "https://example.com/end.png",
            },
        });
        expect(
            requests.find((r) => r.url === IMAGE_ENDPOINT)?.body?.aspect_ratio,
        ).toBeUndefined();
    });

    it("routes image-to-video with only a start frame", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests);

        await callKlingVideoAPI("animate this frame", {
            ...baseParams,
            image: ["https://example.com/start.png"],
        });

        const submission = requests.find((r) => r.url === IMAGE_ENDPOINT);
        expect(submission?.url).toBe(IMAGE_ENDPOINT);
        expect(submission?.body).toMatchObject({
            start_image_url: "https://example.com/start.png",
        });
        expect(submission?.body?.end_image_url).toBeUndefined();
    });

    it("uses billable units even when they differ from the requested duration", async () => {
        mockKlingFetch([], "COMPLETED", "3");
        const result = await callKlingVideoAPI("scene", {
            ...baseParams,
            duration: 3,
        });
        expect(result.trackingData?.usage?.completionVideoSeconds).toBeCloseTo(
            5,
        );
    });

    it.each([null, "0", "NaN", "-1"])(
        "rejects missing or invalid fal billable units: %s",
        async (units) => {
            mockKlingFetch([], "COMPLETED", units);
            await expect(
                callKlingVideoAPI("scene", baseParams),
            ).rejects.toMatchObject({ status: 502 });
        },
    );

    it("recovers a dropped status connection without resubmitting the paid job", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "1.8", 1);
        const result = await callKlingVideoAPI("scene", baseParams);
        expect(requests.filter((r) => r.url === TEXT_ENDPOINT)).toHaveLength(1);
        expect(requests.filter((r) => r.url === STATUS_URL)).toHaveLength(2);
        expect(result.trackingData?.usage?.completionVideoSeconds).toBe(3);
    });

    it("surfaces a failed generation as an upstream error", async () => {
        mockKlingFetch([], "FAILED");

        await expect(
            callKlingVideoAPI("will fail", baseParams),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("bills fal's live unit price instead of the pinned constant when fal reprices", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "2", 0, {
            ...DEFAULT_PRICING,
            // fal raises the standard text-to-video unit price from $0.14.
            "fal-ai/kling-video/v3/standard/text-to-video": 0.3,
        });

        const result = await callKlingVideoAPI("scene", baseParams);

        // 2 units at fal's live $0.30 = $0.60; the caller's rate is
        // $0.084/s, so the billed seconds are 0.6 / 0.084 = 7.142857143.
        expect(result.trackingData?.usage?.completionVideoSeconds).toBeCloseTo(
            7.142857143,
            8,
        );
    });

    it("reads the unit price before the paid submission", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests);

        await callKlingVideoAPI("scene", baseParams);

        const pricingIndex = requests.findIndex((r) =>
            r.url.startsWith(PRICING_API),
        );
        const submissionIndex = requests.findIndex(
            (r) => r.url === TEXT_ENDPOINT,
        );
        expect(pricingIndex).toBeGreaterThanOrEqual(0);
        expect(submissionIndex).toBeGreaterThan(pricingIndex);
    });

    it("fails closed when fal pricing cannot be read, before any paid submission", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "1.8", 0, {});

        await expect(
            callKlingVideoAPI("scene", baseParams),
        ).rejects.toMatchObject({
            status: 502,
        });

        // A pricing failure must cost nothing: no queue submission, no
        // status poll, no result read, no video download.
        expect(
            requests.filter((r) => r.url.startsWith(PRICING_API)),
        ).toHaveLength(1);
        expect(
            requests.filter(
                (r) => r.url !== undefined && !r.url.startsWith(PRICING_API),
            ),
        ).toHaveLength(0);
    });
});
