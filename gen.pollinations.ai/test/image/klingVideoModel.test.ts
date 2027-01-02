import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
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
const FLASH_EDIT_ENDPOINT =
    "https://queue.fal.run/kling/v4/flash/video-to-video";
const FLASH_REFERENCE_ENDPOINT =
    "https://queue.fal.run/kling/v4/flash/reference-to-video";
const STATUS_URL =
    "https://queue.fal.run/fal-ai/kling-video/requests/test/status";
const RESULT_URL = "https://queue.fal.run/fal-ai/kling-video/requests/test";
const VIDEO_URL = "https://fal.media/kling-test.mp4";
const VIDEO_BYTES = new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112]);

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
            if (href.startsWith("https://api.fal.ai/v1/models/pricing?")) {
                return Response.json({
                    prices: [
                        {
                            endpoint_id: new URL(href).searchParams.get(
                                "endpoint_id",
                            ),
                            unit_price: 0.094,
                            currency: "USD",
                        },
                    ],
                });
            }
            if (
                href === TEXT_ENDPOINT ||
                href === IMAGE_ENDPOINT ||
                href === FLASH_TEXT_ENDPOINT ||
                href === FLASH_IMAGE_ENDPOINT ||
                href === FLASH_EDIT_ENDPOINT ||
                href === FLASH_REFERENCE_ENDPOINT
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

        expect(requests[0]).toMatchObject({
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

        expect(requests[0].url).toBe(FLASH_TEXT_ENDPOINT);
        expect(requests[0].body).toEqual({
            prompt: "a drone flyover of misty mountains",
            duration: 5,
            aspect_ratio: "21:9",
        });
        expect(result.durationSeconds).toBe(5);
        expect(result.trackingData).toEqual({
            actualModel: "kwaivgi/kling-v4.0-flash",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("edits a Kling 4.0 Flash source video at its own length and bills input seconds", async () => {
        const requests: ProviderRequest[] = [];
        // Live fal receipt for a 3 s 720p edit (2026-12-18): 4.0213 units
        // at $0.094 = $0.378 = 6 s x $0.063 (3 s out + 3 s in).
        mockKlingFetch(requests, "COMPLETED", "4.0213");
        const source = "https://media.pollinations.ai/source.mp4";
        const style = "https://media.pollinations.ai/style.png";

        const result = await callKlingVideoAPI(
            "turn the square into a red ball",
            {
                ...baseParams,
                model: "kwaivgi/kling-v4.0-flash",
                duration: undefined,
                task_type: "edit",
                reference_videos: [source],
                reference_images: [style],
            },
            "kwaivgi/kling-v4.0-flash",
        );

        expect(new URL(requests[0].url).searchParams.get("endpoint_id")).toBe(
            "kling/v4/flash/video-to-video",
        );
        expect(requests[1]).toEqual({
            url: FLASH_EDIT_ENDPOINT,
            body: {
                prompt: "turn the square into a red ball",
                video_url: source,
                image_urls: [style],
            },
        });
        const { usage } = result.trackingData;
        expect(usage.completionVideoSeconds).toBeCloseTo(6, 3);
        const billing = calculateUsageBilling({
            model: "kwaivgi/kling-v4.0-flash",
            usage,
            servedBy: IMAGE_SERVICES["kwaivgi/kling-v4.0-flash"],
            input: { hasReferenceVideo: true },
        });
        expect(billing.cost.totalCost).toBeCloseTo(4.0213 * 0.094, 6);
    });

    it("sends Kling 4.0 Flash reference media to reference-to-video", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "5");
        const start = "https://media.pollinations.ai/start.png";
        const ref = "https://media.pollinations.ai/ref.png";

        const result = await callKlingVideoAPI(
            "@Image1 walks in",
            {
                ...baseParams,
                model: "kwaivgi/kling-v4.0-flash",
                aspectRatio: "9:16",
                image: [start],
                reference_images: [ref],
            },
            "kwaivgi/kling-v4.0-flash",
        );

        expect(requests[1]).toEqual({
            url: FLASH_REFERENCE_ENDPOINT,
            body: {
                prompt: "@Image1 walks in",
                duration: 5,
                aspect_ratio: "9:16",
                image_urls: [ref],
                start_image_url: start,
            },
        });
        // Without a video input the base $0.094/s sheet applies.
        expect(result.trackingData.usage.completionVideoSeconds).toBe(5);
    });

    it("refuses a start frame plus 10 reference images before calling fal", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests, "COMPLETED", "5");
        await expect(
            callKlingVideoAPI(
                "a crowd",
                {
                    ...baseParams,
                    model: "kwaivgi/kling-v4.0-flash",
                    image: ["https://media.pollinations.ai/start.png"],
                    reference_images: Array.from(
                        { length: 10 },
                        (_, i) => `https://media.pollinations.ai/${i}.png`,
                    ),
                },
                "kwaivgi/kling-v4.0-flash",
            ),
        ).rejects.toThrow(/at most 10 images/);
        expect(requests).toHaveLength(0);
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

        expect(requests[0].url).toBe(FLASH_IMAGE_ENDPOINT);
        expect(requests[0].body).toEqual({
            prompt: "bring this portrait to life",
            start_image_url: "https://example.com/first.png",
            duration: 4,
        });
        expect(result.durationSeconds).toBe(4);
        expect(result.trackingData).toEqual({
            actualModel: "kwaivgi/kling-v4.0-flash",
            usage: { completionVideoSeconds: 4 },
        });
    });

    it.each([
        [
            "kwaivgi/kling-v3.0-pro",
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
            const kling = model === "kwaivgi/kling-v3.0-pro";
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
        expect(requests[0].body?.aspect_ratio).toBe("16:9");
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

        expect(requests[0].body).toMatchObject({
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

        expect(requests[0]).toMatchObject({
            url: IMAGE_ENDPOINT,
            body: {
                start_image_url: "https://example.com/start.png",
                end_image_url: "https://example.com/end.png",
            },
        });
        expect(requests[0].body?.aspect_ratio).toBeUndefined();
    });

    it("routes image-to-video with only a start frame", async () => {
        const requests: ProviderRequest[] = [];
        mockKlingFetch(requests);

        await callKlingVideoAPI("animate this frame", {
            ...baseParams,
            image: ["https://example.com/start.png"],
        });

        expect(requests[0].url).toBe(IMAGE_ENDPOINT);
        expect(requests[0].body).toMatchObject({
            start_image_url: "https://example.com/start.png",
        });
        expect(requests[0].body?.end_image_url).toBeUndefined();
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
});
