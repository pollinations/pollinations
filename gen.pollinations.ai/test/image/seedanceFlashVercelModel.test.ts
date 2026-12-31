import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callVercelSeedanceAPI } from "../../src/image/models/seedanceFlashVercelModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const params: ImageParams = {
    model: "bytedance/seedance-2.5-flash",
    width: 854,
    height: 480,
    resolution: "480p",
    duration: 4,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
};
const first = "https://example.com/first.png";
const last = "https://example.com/last.png";
const video = "https://example.com/ref.mp4";
const audio = "https://example.com/ref.wav";

afterEach(() => vi.restoreAllMocks());

describe("Vercel Seedance 2.6", () => {
    it.each([
        {
            model: "bytedance/seedance-2.6-flash",
            resolution: "1080p",
            size: "1920x1080",
            variant: "1080p",
            rate: 3.36,
        },
        {
            model: "bytedance/seedance-2.6",
            resolution: undefined,
            size: "1280x720",
            variant: undefined,
            rate: 11.7,
        },
        {
            model: "bytedance/seedance-2.6",
            resolution: "1080p",
            size: "1920x1080",
            variant: "1080p",
            rate: 12.8,
        },
    ] as const)(
        "$model requests $size and bills $rate per million tokens",
        async ({ model, resolution, size, rate }) => {
            syncImageEnv({ AI_GATEWAY_API_KEY: "test" } as CloudflareBindings, [
                "AI_GATEWAY_API_KEY",
            ]);
            let body: Record<string, unknown> = {};
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (url, init) => {
                    if (String(url).endsWith("/video-model/start")) {
                        body = JSON.parse(String(init?.body));
                        return Response.json({
                            operation: { gatewayJobId: "test-job" },
                        });
                    }
                    return Response.json({
                        status: "completed",
                        videos: [
                            {
                                type: "base64",
                                data: "AAAA",
                                mediaType: "video/mp4",
                            },
                        ],
                        providerMetadata: {
                            bytedance: {
                                usage: { completion_tokens: 100_000 },
                            },
                        },
                    });
                },
            );
            const result = await callVercelSeedanceAPI("a boat", {
                ...params,
                model,
                resolution,
            });
            expect(body).toMatchObject({ resolution: size });
            const billing = calculateUsageBilling({
                model,
                servedBy: IMAGE_SERVICES[model],
                usage: result.trackingData.usage,
                input: { resolution },
            });
            expect(billing.cost.totalCost).toBeCloseTo(rate / 10, 10);
        },
    );
});

it.each([{ completionVideoTokens: 100_000 }, {}])(
    "quotes Vercel's rate when OpenRouter serves Seedance 2.6 Flash (%o)",
    (usage) => {
        const model = "bytedance/seedance-2.6-flash";
        const billing = calculateUsageBilling({
            model,
            usage,
            servedBy: IMAGE_SERVICES[`${model}:openrouter`],
            quotedBy: IMAGE_SERVICES[model],
            // 100k tokens at OpenRouter's $4.70/M, before its 5.5% fee.
            input: { providerBilling: { units: 0.47, unitCost: 1.055 } },
        });
        expect(billing.price.totalPrice).toBeCloseTo(0.376, 10);
        expect(billing.cost.totalCost).toBeCloseTo(0.47 * 1.055, 10);
    },
);

describe("Vercel Seedance Flash input modes", () => {
    it.each([
        {
            inputs: { image: [first, last] },
            expected: {
                frameImages: [
                    {
                        frameType: "first_frame",
                        image: { type: "url", url: first },
                    },
                    {
                        frameType: "last_frame",
                        image: { type: "url", url: last },
                    },
                ],
            },
        },
        {
            inputs: {
                reference_images: [first],
                reference_videos: [video],
                reference_audios: [audio],
            },
            expected: {
                inputReferences: [
                    { type: "url", url: first, mediaType: "image/*" },
                    { type: "url", url: video, mediaType: "video/*" },
                ],
                providerOptions: { bytedance: { referenceAudio: [audio] } },
            },
        },
    ])("preserves the upstream media roles", async ({ inputs, expected }) => {
        syncImageEnv({ AI_GATEWAY_API_KEY: "test" } as CloudflareBindings, [
            "AI_GATEWAY_API_KEY",
        ]);
        let body: unknown;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            if (String(url).endsWith("/video-model/start")) {
                body = JSON.parse(String(init?.body));
                return Response.json({
                    operation: { gatewayJobId: "test-job" },
                });
            }
            expect(new Request(url, init).url).toMatch(
                /\/video-model\/status$/,
            );
            return Response.json({
                status: "completed",
                videos: [
                    { type: "base64", data: "AAAA", mediaType: "video/mp4" },
                ],
                providerMetadata: {
                    bytedance: { usage: { completion_tokens: 24500 } },
                },
            });
        });
        const result = await callVercelSeedanceAPI("a boat", {
            ...params,
            ...inputs,
        });
        expect(body).toMatchObject({ ...expected, resolution: "864x480" });
        if ("image" in inputs) expect(body).not.toHaveProperty("aspectRatio");
        const billing = calculateUsageBilling({
            model: params.model,
            servedBy: IMAGE_SERVICES["bytedance/seedance-2.5-flash"],
            usage: result.trackingData.usage,
            input: { hasReferenceVideo: "reference_videos" in inputs },
        });
        expect(billing.cost.totalCost).toBeCloseTo(
            "image" in inputs ? 0.1715 : 0.10535,
            10,
        );
        expect(billing.price.totalPrice).toBeCloseTo(
            billing.cost.totalCost,
            10,
        );
        expect(result.trackingData.usage.completionVideoTokens).toBe(24500);
    });
    it.each([
        {
            inputs: {},
            expected: { duration: -1 },
        },
        {
            inputs: { aspectRatio: "adaptive" },
            expected: { duration: -1 },
        },
        {
            inputs: { task_type: "edit", duration: 6, aspectRatio: "9:16" },
            expected: {
                duration: -1,
                providerOptions: {
                    bytedance: { omni_reference_task_type: "edit" },
                },
            },
        },
        {
            inputs: { task_type: "extend", duration: 6 },
            expected: {
                duration: 6,
                providerOptions: {
                    bytedance: { omni_reference_task_type: "extend" },
                },
            },
        },
        {
            inputs: {
                task_type: "reference",
                duration: 6,
                aspectRatio: "9:16",
            },
            expected: {
                duration: 6,
                aspectRatio: "9:16",
                providerOptions: {
                    bytedance: { omni_reference_task_type: "reference" },
                },
            },
        },
    ] as const)(
        "shapes a reference-video request with $inputs for ModelArk",
        async ({ inputs, expected }) => {
            syncImageEnv({ AI_GATEWAY_API_KEY: "test" } as CloudflareBindings, [
                "AI_GATEWAY_API_KEY",
            ]);
            let body: Record<string, unknown> = {};
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (url, init) => {
                    if (String(url).endsWith("/video-model/start")) {
                        body = JSON.parse(String(init?.body));
                        return Response.json({
                            operation: { gatewayJobId: "test-job" },
                        });
                    }
                    return Response.json({
                        status: "completed",
                        videos: [
                            {
                                type: "base64",
                                data: "AAAA",
                                mediaType: "video/mp4",
                            },
                        ],
                        providerMetadata: {
                            bytedance: { usage: { completion_tokens: 24500 } },
                        },
                    });
                },
            );
            const result = await callVercelSeedanceAPI(
                "Edit @Video1: make the sky red",
                {
                    ...params,
                    duration: undefined,
                    reference_videos: [video],
                    ...inputs,
                },
            );
            expect(body).toMatchObject(expected);
            if (!("aspectRatio" in expected))
                expect(body).not.toHaveProperty("aspectRatio");
            if (!("providerOptions" in expected))
                expect(body).not.toHaveProperty(
                    "providerOptions.bytedance.omni_reference_task_type",
                );
            expect(result.trackingData.usage).toEqual(
                expected.duration > 0
                    ? {
                          completionVideoSeconds: expected.duration,
                          completionVideoTokens: 24500,
                      }
                    : { completionVideoTokens: 24500 },
            );
        },
    );
    it("retries a transient status failure on the same accepted job", async () => {
        syncImageEnv({ AI_GATEWAY_API_KEY: "test" } as CloudflareBindings, [
            "AI_GATEWAY_API_KEY",
        ]);
        let starts = 0;
        const operation = { gatewayJobId: "one-paid-job" };
        const polled: (typeof operation)[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const request = new Request(url, init);
            if (request.url.endsWith("/video-model/start")) {
                starts++;
                return Response.json({ operation });
            }
            const body = (await request.json()) as {
                operation: typeof operation;
            };
            polled.push(body.operation);
            if (polled.length === 1)
                return new Response("timeout", { status: 500 });
            return Response.json({
                status: "completed",
                videos: [
                    { type: "base64", data: "AAAA", mediaType: "video/mp4" },
                ],
                providerMetadata: {
                    bytedance: { usage: { completion_tokens: 24500 } },
                },
            });
        });
        const result = await callVercelSeedanceAPI("a boat", params);
        expect(starts).toBe(1);
        expect(polled).toEqual([operation, operation]);
        expect(result.trackingData.usage.completionVideoTokens).toBe(24500);
    }, 10000);
    it("does not retry a failed submission", async () => {
        syncImageEnv({ AI_GATEWAY_API_KEY: "test" } as CloudflareBindings, [
            "AI_GATEWAY_API_KEY",
        ]);
        const submit = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(
                Response.json(
                    { error: { message: "gateway unavailable" } },
                    { status: 503 },
                ),
            );
        await expect(callVercelSeedanceAPI("a boat", params)).rejects.toThrow();
        expect(submit).toHaveBeenCalledTimes(1);
    });
});
