import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthResult } from "../../src/image/createAndReturnImages.ts";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callOpenRouterFlux2MaxAPI,
    callOpenRouterFlux3API,
    callOpenRouterFlux31API,
    callOpenRouterGeminiImageAPI,
    callOpenRouterGrokImagineImage2API,
    callOpenRouterMaiImageAPI,
    callOpenRouterMiniMaxH3ImageAPI,
    callOpenRouterQwenImage3API,
    callOpenRouterQwenImage21ProAPI,
    callOpenRouterRecraftFlashAPI,
    callOpenRouterRecraftProVectorAPI,
    callOpenRouterRecraftVectorAPI,
    callOpenRouterRiverflowAPI,
    callOpenRouterSeedream55API,
    callOpenRouterSeedreamFlashAPI,
    callOpenRouterSeedreamProAPI,
    mapOpenRouterGeminiImageUsage,
} from "../../src/image/models/openRouterImageModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const OPENROUTER_IMAGE_URL = "https://openrouter.ai/api/v1/images";
const REFERENCE_IMAGE_URL = "https://example.com/reference.png";
const WIDE_REFERENCE_IMAGE_URL = "https://example.com/wide-reference.png";
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const PNG_DATA_URI = `data:image/png;base64,${PNG.toString("base64")}`;
const WIDE_PNG = Buffer.alloc(24);
WIDE_PNG.set([0x89, 0x50, 0x4e, 0x47]);
WIDE_PNG.writeUInt32BE(2560, 16);
WIDE_PNG.writeUInt32BE(1440, 20);
const WIDE_PNG_DATA_URI = `data:image/png;base64,${WIDE_PNG.toString("base64")}`;

const baseParams: ImageParams = {
    model: "x-ai/grok-imagine-image-2.0",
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

function mockOpenRouterFetch(requests: Record<string, unknown>[]) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href !== OPENROUTER_IMAGE_URL) {
                return new Response("unexpected URL", { status: 404 });
            }

            requests.push(
                JSON.parse(init?.body as string) as Record<string, unknown>,
            );
            return new Response(
                JSON.stringify({
                    data: [{ b64_json: "AQID" }],
                    usage: { cost: 0.05 },
                }),
                { status: 200 },
            );
        });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("OpenRouter MiniMax H3 Image", () => {
    it.each([
        "minimax/minimax-h3-image",
        "minimax/minimax-h3-image-highspeed",
    ] as const)(
        "routes %s editing with token usage and receipt billing",
        async (model) => {
            syncImageEnv(
                {
                    OPENROUTER_API_KEY: "openrouter-test-key",
                } as CloudflareBindings,
                ["OPENROUTER_API_KEY"],
            );
            const requests: Record<string, unknown>[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (url, init) => {
                    const href = url.toString();
                    if (href === REFERENCE_IMAGE_URL) {
                        return new Response(PNG, {
                            headers: { "Content-Type": "image/png" },
                        });
                    }
                    expect(href).toBe(OPENROUTER_IMAGE_URL);
                    expect(
                        new Headers(init?.headers).get("authorization"),
                    ).toBe("Bearer openrouter-test-key");
                    requests.push(JSON.parse(String(init?.body)));
                    return Response.json({
                        data: [{ b64_json: PNG.toString("base64") }],
                        usage: {
                            cost: 0.07,
                            prompt_tokens: 120,
                            prompt_tokens_details: { image_tokens: 80 },
                            completion_tokens: 500,
                            completion_tokens_details: { image_tokens: 500 },
                        },
                    });
                },
            );
            const result = await callOpenRouterMiniMaxH3ImageAPI(
                "edit this image",
                {
                    ...baseParams,
                    model: `${model}:openrouter`,
                    resolution: "2k",
                    aspectRatio: "9:16",
                    image: [REFERENCE_IMAGE_URL],
                },
            );
            expect(requests[0]).toEqual({
                model,
                prompt: "edit this image",
                n: 1,
                seed: 42,
                resolution: "2K",
                aspect_ratio: "9:16",
                provider: { only: ["minimax"], allow_fallbacks: false },
                input_references: [
                    { type: "image_url", image_url: { url: PNG_DATA_URI } },
                ],
            });
            expect(result.trackingData).toEqual({
                actualModel: `${model}:openrouter`,
                usage: {
                    promptTextTokens: 40,
                    promptImageTokens: 80,
                    completionImageTokens: 500,
                },
                providerBilling: { units: 0.07, unitCost: 1.055 },
            });
        },
    );
    it("keeps the provider fee off the wallet even when no token breakdown is returned", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        mockOpenRouterFetch([]);
        const model = "minimax/minimax-h3-image";
        const fallback = "minimax/minimax-h3-image:openrouter";
        const { trackingData } = await callOpenRouterMiniMaxH3ImageAPI(
            "a woven basket",
            { ...baseParams, model: fallback },
        );
        expect(trackingData?.usage).toEqual({});
        const billing = calculateUsageBilling({
            model,
            usage: trackingData?.usage ?? {},
            input: { providerBilling: trackingData?.providerBilling },
            servedBy: IMAGE_SERVICES[fallback],
            quotedBy: IMAGE_SERVICES[model],
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.05275, 8);
        expect(billing.price.totalPrice).toBe(0.05);
    });

    it("keeps an unsplit reference edit prompt out of text-only usage", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                data: [{ b64_json: PNG.toString("base64") }],
                usage: {
                    cost: 0.024,
                    prompt_tokens: 4387,
                    completion_tokens: 4096,
                },
            }),
        );
        const { trackingData } = await callOpenRouterMiniMaxH3ImageAPI(
            "edit the reference",
            {
                ...baseParams,
                model: "minimax/minimax-h3-image:openrouter",
                image: [PNG_DATA_URI],
            },
        );
        expect(trackingData?.usage).toEqual({ completionImageTokens: 4096 });
    });

    it("rejects an image whose provider receipt is missing", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                data: [{ b64_json: PNG.toString("base64") }],
                usage: { completion_tokens: 10 },
            }),
        );
        await expect(
            callOpenRouterMiniMaxH3ImageAPI("a woven basket", {
                ...baseParams,
                model: "minimax/minimax-h3-image:openrouter",
            }),
        ).rejects.toThrow("OpenRouter returned invalid image billing usage");
    });
});

describe("OpenRouter MAI Image", () => {
    const userInfo = { userId: "user-1" } as AuthResult;
    const maiParams: ImageParams = {
        ...baseParams,
        model: "microsoft/mai-image-2.6-flash:openrouter",
        width: 1344,
        height: 768,
    };

    function mockMaiFetch(
        requests: Record<string, unknown>[],
        usage: Record<string, unknown>,
    ) {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            // Azure Content Safety checks the prompt and references first.
            if (String(url) !== OPENROUTER_IMAGE_URL) {
                return Response.json({ categoriesAnalysis: [] });
            }
            requests.push(JSON.parse(init?.body as string));
            return Response.json({ data: [{ b64_json: "AQID" }], usage });
        });
    }

    it("pins Azure, sends the exact size and bills the reported tokens", async () => {
        const requests: Record<string, unknown>[] = [];
        mockMaiFetch(requests, {
            prompt_tokens: 5,
            completion_tokens: 1008,
            completion_tokens_details: { image_tokens: 1008 },
        });

        const result = await callOpenRouterMaiImageAPI(
            "a lighthouse",
            maiParams,
            userInfo,
        );

        expect(requests[0]).toEqual({
            model: "microsoft/mai-image-2.6-flash",
            prompt: "a lighthouse",
            n: 1,
            size: "1344x768",
            provider: { only: ["azure"], allow_fallbacks: false },
        });
        expect(result.trackingData).toEqual({
            actualModel: "microsoft/mai-image-2.6-flash:openrouter",
            usage: { promptTextTokens: 5, completionImageTokens: 1008 },
        });
    });

    it("sends edits without a size and bills the prompt as image input", async () => {
        const requests: Record<string, unknown>[] = [];
        mockMaiFetch(requests, {
            prompt_tokens: 329,
            completion_tokens: 1020,
            completion_tokens_details: { image_tokens: 1020 },
        });

        const result = await callOpenRouterMaiImageAPI(
            "make it pink",
            { ...maiParams, image: [PNG_DATA_URI] },
            userInfo,
        );

        expect(requests[0]).not.toHaveProperty("size");
        expect(requests[0].input_references).toEqual([
            { type: "image_url", image_url: { url: PNG_DATA_URI } },
        ]);
        expect(result.trackingData?.usage).toEqual({
            promptImageTokens: 329,
            completionImageTokens: 1020,
        });
    });

    it("rejects an image without output token usage", async () => {
        mockMaiFetch([], { prompt_tokens: 5, completion_tokens: 0 });

        await expect(
            callOpenRouterMaiImageAPI("a lighthouse", maiParams, userInfo),
        ).rejects.toMatchObject({ status: 502 });
    });
});

describe("OpenRouter Grok Imagine Image 2.0", () => {
    it.each([
        ["low", undefined, "1K"],
        ["low", "2k", "2K"],
        ["medium", undefined, "1K"],
        ["medium", "2k", "2K"],
    ] as const)(
        "forwards %s quality at %s resolution",
        async (quality, resolution, expectedResolution) => {
            syncImageEnv(
                {
                    OPENROUTER_API_KEY: "openrouter-test-key",
                } as CloudflareBindings,
                ["OPENROUTER_API_KEY"],
            );
            const requests: Record<string, unknown>[] = [];
            mockOpenRouterFetch(requests);

            const result = await callOpenRouterGrokImagineImage2API(
                "test prompt",
                {
                    ...baseParams,
                    model: "x-ai/grok-imagine-image-2.0:openrouter",
                    quality,
                    resolution,
                    image: [
                        "https://example.com/one.png",
                        "https://example.com/two.png",
                        "https://example.com/three.png",
                    ],
                },
            );

            expect(requests[0]).toEqual({
                model: "x-ai/grok-imagine-image-2.0",
                prompt: "test prompt",
                n: 1,
                resolution: expectedResolution,
                quality,
                provider: {
                    only: ["xai"],
                    allow_fallbacks: false,
                },
                aspect_ratio: "1:1",
                input_references: [
                    {
                        type: "image_url",
                        image_url: { url: "https://example.com/one.png" },
                    },
                    {
                        type: "image_url",
                        image_url: { url: "https://example.com/two.png" },
                    },
                    {
                        type: "image_url",
                        image_url: { url: "https://example.com/three.png" },
                    },
                ],
            });
            expect(result.trackingData).toEqual({
                actualModel: "x-ai/grok-imagine-image-2.0:openrouter",
                usage: {
                    promptImageTokens: 3,
                    completionImageTokens: 1,
                },
            });
        },
    );

    it("returns content-policy refusals as client errors", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                data: [],
                error: {
                    message: "Request refused by content policy",
                    metadata: { error_type: "content_policy_violation" },
                },
            }),
        );

        await expect(
            callOpenRouterGrokImagineImage2API("test prompt", {
                ...baseParams,
                model: "x-ai/grok-imagine-image-2.0:openrouter",
            }),
        ).rejects.toMatchObject({
            status: 400,
            message: "Request refused by content policy",
        });
    });
});

describe("OpenRouter FLUX.2 Max", () => {
    // OpenRouter picks the output size from the aspect ratio; this is what a
    // 1:1 request returns regardless of the requested width and height.
    const SQUARE_PNG = Buffer.alloc(24);
    SQUARE_PNG.set([0x89, 0x50, 0x4e, 0x47]);
    SQUARE_PNG.writeUInt32BE(1024, 16);
    SQUARE_PNG.writeUInt32BE(1024, 20);

    function mockFlux2MaxFetch(
        requests: Record<string, unknown>[],
        body: Record<string, unknown> = {
            data: [{ b64_json: SQUARE_PNG.toString("base64") }],
            usage: { cost: 0.07 },
        },
    ) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = typeof url === "string" ? url : url.toString();
                if (
                    href === REFERENCE_IMAGE_URL ||
                    href === WIDE_REFERENCE_IMAGE_URL
                ) {
                    return new Response(
                        href === WIDE_REFERENCE_IMAGE_URL ? WIDE_PNG : PNG,
                        { headers: { "Content-Type": "image/png" } },
                    );
                }
                if (href !== OPENROUTER_IMAGE_URL) {
                    return new Response("unexpected URL", { status: 404 });
                }
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json(body);
            });
    }

    it("downloads and inlines reference images as data URIs (BFL rejects redirects on raw URLs)", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockFlux2MaxFetch(requests);

        const result = await callOpenRouterFlux2MaxAPI("test prompt", {
            ...baseParams,
            model: "black-forest-labs/flux.2-max:openrouter",
            image: [REFERENCE_IMAGE_URL, WIDE_REFERENCE_IMAGE_URL],
        });

        expect(requests[0]).toEqual({
            model: "black-forest-labs/flux.2-max",
            prompt: "test prompt",
            n: 1,
            seed: 42,
            provider: {
                only: ["black-forest-labs/us-3"],
                allow_fallbacks: false,
            },
            aspect_ratio: "1:1",
            input_references: [
                { type: "image_url", image_url: { url: PNG_DATA_URI } },
                {
                    type: "image_url",
                    image_url: {
                        url: `data:image/png;base64,${WIDE_PNG.toString("base64")}`,
                    },
                },
            ],
        });
        // Reference megapixels are charged like on the Replicate primary.
        expect(result.trackingData?.usage.promptImageTokens).toBeCloseTo(
            (1 * 1 + 2560 * 1440) / 1_000_000,
            12,
        );
    });

    it("bills the returned image size and OpenRouter's reported cost, not the requested size", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        mockFlux2MaxFetch([]);

        const result = await callOpenRouterFlux2MaxAPI("test prompt", {
            ...baseParams,
            model: "black-forest-labs/flux.2-max:openrouter",
            width: 2048,
            height: 2048,
        });

        expect(result.trackingData).toEqual({
            actualModel: "black-forest-labs/flux.2-max:openrouter",
            providerBilling: { units: 0.07, unitCost: 1.055 },
            usage: { completionImageTokens: 1.048576 },
        });
    });

    it("rejects a response without a positive reported cost", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        for (const usage of [undefined, { cost: 0 }, { cost: null }]) {
            vi.restoreAllMocks();
            mockFlux2MaxFetch([], {
                data: [{ b64_json: SQUARE_PNG.toString("base64") }],
                usage,
            });
            await expect(
                callOpenRouterFlux2MaxAPI("test prompt", {
                    ...baseParams,
                    model: "black-forest-labs/flux.2-max:openrouter",
                }),
            ).rejects.toMatchObject({
                status: 502,
                message: "OpenRouter returned invalid image billing usage",
            });
        }
    });
});

describe("OpenRouter Seedream 5.5", () => {
    it("routes generation and editing through Seed and bills its receipt", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            if (url.toString() === REFERENCE_IMAGE_URL) {
                return new Response(PNG, {
                    headers: { "Content-Type": "image/png" },
                });
            }
            expect(url.toString()).toBe(OPENROUTER_IMAGE_URL);
            expect(new Headers(init?.headers).get("authorization")).toBe(
                "Bearer openrouter-test-key",
            );
            requests.push(JSON.parse(String(init?.body)));
            return Response.json({
                data: [{ b64_json: PNG.toString("base64") }],
                usage: { cost: 0.115 },
            });
        });
        const result = await callOpenRouterSeedream55API("edit prompt", {
            ...baseParams,
            model: "bytedance-seed/seedream-5-5",
            resolution: "2k",
            width: 1280,
            height: 720,
            dimensionsExplicit: true,
            seed: 42,
            image: Array(10).fill(REFERENCE_IMAGE_URL),
        });
        expect(requests[0]).toMatchObject({
            model: "bytedance-seed/seedream-5-5",
            prompt: "edit prompt",
            seed: 42,
            n: 1,
            resolution: "2K",
            aspect_ratio: "16:9",
            provider: { only: ["seed"], allow_fallbacks: false },
            input_references: Array(10).fill({
                type: "image_url",
                image_url: { url: PNG_DATA_URI },
            }),
        });
        expect(result.trackingData).toEqual({
            actualModel: "bytedance-seed/seedream-5-5:openrouter",
            providerBilling: { units: 0.115, unitCost: 1.055 },
            usage: { promptImageTokens: 10, completionImageTokens: 1 },
        });
        const model = "bytedance-seed/seedream-5-5";
        const billing = calculateUsageBilling({
            model,
            usage: result.trackingData.usage,
            input: {
                resolution: "2k",
                providerBilling: result.trackingData.providerBilling,
            },
            servedBy: IMAGE_SERVICES["bytedance-seed/seedream-5-5:openrouter"],
            quotedBy: IMAGE_SERVICES[model],
        });
        expect(billing.price.totalPrice).toBe(0.115);
        expect(billing.cost.totalCost).toBeCloseTo(0.121325, 10);
    });
});

describe("OpenRouter Seedream 5.0 Flash", () => {
    const flashParams: ImageParams = {
        ...baseParams,
        model: "bytedance/seedream-5.0-flash",
    };

    function setEnvAndMock(
        requests: Record<string, unknown>[],
        usage: { cost?: number } | null = { cost: 0.018 },
    ) {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = typeof url === "string" ? url : url.toString();
                if (href === REFERENCE_IMAGE_URL) {
                    return new Response(PNG, {
                        headers: { "Content-Type": "image/png" },
                    });
                }
                if (href !== OPENROUTER_IMAGE_URL) {
                    return new Response("unexpected URL", { status: 404 });
                }
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({
                    data: [{ b64_json: PNG.toString("base64") }],
                    usage: usage ?? undefined,
                });
            });
    }

    it("maps size, resolution and references to the OpenRouter request", async () => {
        const requests: Record<string, unknown>[] = [];
        setEnvAndMock(requests);

        const result = await callOpenRouterSeedreamFlashAPI("test prompt", {
            ...flashParams,
            width: 720,
            height: 1280,
            resolution: "2k",
            image: [REFERENCE_IMAGE_URL],
        });

        expect(requests[0]).toEqual({
            model: "bytedance-seed/seedream-5-0-flash",
            prompt: "test prompt",
            n: 1,
            seed: 42,
            resolution: "2K",
            aspect_ratio: "9:16",
            provider: { only: ["seed"], allow_fallbacks: false },
            input_references: [
                { type: "image_url", image_url: { url: PNG_DATA_URI } },
            ],
        });
        expect(result.trackingData).toEqual({
            actualModel: "bytedance/seedream-5.0-flash",
            providerBilling: { units: 0.018, unitCost: 1.055 },
            usage: { completionImageTokens: 1 },
        });
    });

    it("defaults to 1K and a square image", async () => {
        const requests: Record<string, unknown>[] = [];
        setEnvAndMock(requests);

        await callOpenRouterSeedreamFlashAPI("test prompt", flashParams);

        expect(requests[0]).toMatchObject({
            resolution: "1K",
            aspect_ratio: "1:1",
        });
    });

    it("honors the explicit aspect ratio ahead of dimensions", async () => {
        const requests: Record<string, unknown>[] = [];
        setEnvAndMock(requests);

        await callOpenRouterSeedreamFlashAPI("test prompt", {
            ...flashParams,
            aspectRatio: "16:9",
            width: 720,
            height: 1280,
        });

        expect(requests[0].aspect_ratio).toBe("16:9");
    });

    it("maps adaptive aspect ratio to the provider's auto mode", async () => {
        const requests: Record<string, unknown>[] = [];
        setEnvAndMock(requests);

        await callOpenRouterSeedreamFlashAPI("test prompt", {
            ...flashParams,
            aspectRatio: "adaptive",
        });

        expect(requests[0].aspect_ratio).toBe("auto");
    });

    it("preserves the provider receipt when it differs from the listed rate", async () => {
        setEnvAndMock([], { cost: 0.027 });

        const result = await callOpenRouterSeedreamFlashAPI(
            "test prompt",
            flashParams,
        );

        expect(result.trackingData.providerBilling).toEqual({
            units: 0.027,
            unitCost: 1.055,
        });
    });

    it.each([null, { cost: 0 }, { cost: -0.018 }, { cost: Infinity }])(
        "rejects an invalid provider receipt: %j",
        async (usage) => {
            setEnvAndMock([], usage);

            await expect(
                callOpenRouterSeedreamFlashAPI("test prompt", flashParams),
            ).rejects.toMatchObject({ status: 502 });
        },
    );

    it("accepts ten reference images", async () => {
        const requests: Record<string, unknown>[] = [];
        setEnvAndMock(requests);

        await callOpenRouterSeedreamFlashAPI("test prompt", {
            ...flashParams,
            image: Array(10).fill(REFERENCE_IMAGE_URL),
        });

        expect(requests[0].input_references).toHaveLength(10);
    });
});

describe("OpenRouter FLUX.3 Image", () => {
    function mockFlux3Fetch(
        requests: Record<string, unknown>[],
        body: Record<string, unknown> = {
            data: [{ b64_json: PNG.toString("base64") }],
            usage: { cost: 0.024 },
        },
    ) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = typeof url === "string" ? url : url.toString();
                if (href === REFERENCE_IMAGE_URL) {
                    return new Response(PNG, {
                        headers: { "Content-Type": "image/png" },
                    });
                }
                if (href !== OPENROUTER_IMAGE_URL) {
                    return new Response("unexpected URL", { status: 404 });
                }
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json(body);
            });
    }

    const flux3Params: ImageParams = {
        ...baseParams,
        model: "black-forest-labs/flux-3-image",
    };

    function setEnv() {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
    }

    it("maps size, resolution and references to the OpenRouter request", async () => {
        setEnv();
        const requests: Record<string, unknown>[] = [];
        mockFlux3Fetch(requests);

        await callOpenRouterFlux3API("test prompt", {
            ...flux3Params,
            width: 1280,
            height: 720,
            resolution: "2k",
            image: [REFERENCE_IMAGE_URL],
        });

        expect(requests[0]).toEqual({
            model: "black-forest-labs/flux-3-image",
            prompt: "test prompt",
            n: 1,
            resolution: "2K",
            aspect_ratio: "16:9",
            provider: {
                only: ["black-forest-labs"],
                allow_fallbacks: false,
            },
            input_references: [
                { type: "image_url", image_url: { url: PNG_DATA_URI } },
            ],
        });
    });

    it("requests the FLUX 3.1 Fast variant at 4K", async () => {
        setEnv();
        const requests: Record<string, unknown>[] = [];
        mockFlux3Fetch(requests);

        await callOpenRouterFlux31API("test prompt", {
            ...flux3Params,
            model: "black-forest-labs/flux-3-1-image",
            width: 1280,
            height: 720,
            resolution: "4k",
        });

        expect(requests[0]).toEqual({
            model: "black-forest-labs/flux-3-1-image",
            prompt: "test prompt",
            n: 1,
            resolution: "4K",
            quality: "low",
            aspect_ratio: "16:9",
            provider: {
                only: ["black-forest-labs"],
                allow_fallbacks: false,
            },
        });
    });

    it.each(["9:16", "adaptive"] as const)(
        "honors explicit %s framing over square dimensions",
        async (aspectRatio) => {
            setEnv();
            const requests: Record<string, unknown>[] = [];
            mockFlux3Fetch(requests);
            await callOpenRouterFlux3API("test prompt", {
                ...flux3Params,
                aspectRatio,
            });
            expect(requests[0].aspect_ratio).toBe(
                aspectRatio === "adaptive" ? "auto" : "9:16",
            );
        },
    );

    it("defaults to 1K and bills OpenRouter's reported cost", async () => {
        setEnv();
        const requests: Record<string, unknown>[] = [];
        mockFlux3Fetch(requests);

        const result = await callOpenRouterFlux3API("test prompt", flux3Params);

        expect(requests[0]).toMatchObject({
            resolution: "1K",
            aspect_ratio: "1:1",
        });
        expect(result.trackingData).toEqual({
            actualModel: "black-forest-labs/flux-3-image",
            providerBilling: { units: 0.024, unitCost: 1.055 },
            usage: { completionImageTokens: 1 },
        });
    });

    it("rejects a response without a positive reported cost", async () => {
        setEnv();
        for (const usage of [
            undefined,
            { cost: 0 },
            { cost: null },
            { cost: -1 },
            { cost: Number.POSITIVE_INFINITY },
        ]) {
            vi.restoreAllMocks();
            mockFlux3Fetch([], {
                data: [{ b64_json: PNG.toString("base64") }],
                usage,
            });
            await expect(
                callOpenRouterFlux3API("test prompt", flux3Params),
            ).rejects.toMatchObject({
                status: 502,
                message: "OpenRouter returned invalid image billing usage",
            });
        }
    });
});

const geminiUsage = {
    prompt_tokens: 9,
    completion_tokens: 1290,
    total_tokens: 1299,
    cost: 0.0387027,
    is_byok: false,
    prompt_tokens_details: {},
    completion_tokens_details: {
        reasoning_tokens: 0,
        image_tokens: 1290,
    },
};

function mockGeminiFetch(
    requests: Record<string, unknown>[],
    usage: Record<string, unknown> = geminiUsage,
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === REFERENCE_IMAGE_URL) {
                return new Response(PNG, {
                    status: 200,
                    headers: { "Content-Type": "image/png" },
                });
            }
            if (href !== OPENROUTER_IMAGE_URL) {
                return new Response("unexpected URL", { status: 404 });
            }

            requests.push(
                JSON.parse(init?.body as string) as Record<string, unknown>,
            );
            return Response.json({
                data: [
                    {
                        b64_json: PNG.toString("base64"),
                        media_type: "image/png",
                    },
                ],
                usage,
            });
        });
}

describe("OpenRouter Gemini image", () => {
    it("pins NanoBanana to Google Vertex with no fallback", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockGeminiFetch(requests);

        const result = await callOpenRouterGeminiImageAPI("test prompt", {
            ...baseParams,
            model: "google/gemini-2.5-flash-image:openrouter:vertex-global",
            width: 1024,
            height: 1024,
        });

        expect(requests).toEqual([
            {
                model: "google/gemini-2.5-flash-image",
                prompt: "test prompt",
                n: 1,
                aspect_ratio: "1:1",
                seed: 42,
                provider: {
                    only: ["google-vertex/global"],
                    allow_fallbacks: false,
                },
            },
        ]);
        expect(result.trackingData).toEqual({
            actualModel:
                "google/gemini-2.5-flash-image:openrouter:vertex-global",
            usage: {
                promptTextTokens: 9,
                completionImageTokens: 1290,
            },
        });
    });

    it("routes NanoBanana 2 at the matching resolution and reasoning tier", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockGeminiFetch(requests, {
            prompt_tokens: 12,
            completion_tokens: 2536,
            total_tokens: 2548,
            cost: 0.151254,
            prompt_tokens_details: {},
            completion_tokens_details: {
                reasoning_tokens: 4,
                image_tokens: 2520,
            },
        });

        const result = await callOpenRouterGeminiImageAPI("test prompt", {
            ...baseParams,
            model: "google/gemini-3.1-flash-image:openrouter:vertex-global",
            width: 1920,
            height: 1080,
            reasoning: "pro",
        });

        expect(requests).toEqual([
            {
                model: "google/gemini-3.1-flash-image",
                prompt: "test prompt",
                n: 1,
                aspect_ratio: "16:9",
                seed: 42,
                provider: {
                    only: ["google-vertex/global"],
                    allow_fallbacks: false,
                },
                resolution: "2K",
                reasoning_effort: "high",
            },
        ]);
        expect(result.trackingData).toEqual({
            actualModel:
                "google/gemini-3.1-flash-image:openrouter:vertex-global",
            usage: {
                promptTextTokens: 12,
                completionTextTokens: 12,
                completionReasoningTokens: 4,
                completionImageTokens: 2520,
            },
        });
    });

    it.each([
        [1024, 1024, "1K"],
        [1920, 1080, "2K"],
        [3840, 2160, "4K"],
    ] as const)(
        "maps %sx%s NanoBanana 2 requests to %s",
        async (width, height, expectedResolution) => {
            syncImageEnv(
                {
                    OPENROUTER_API_KEY: "openrouter-test-key",
                } as CloudflareBindings,
                ["OPENROUTER_API_KEY"],
            );
            const requests: Record<string, unknown>[] = [];
            mockGeminiFetch(requests);

            await callOpenRouterGeminiImageAPI("test prompt", {
                ...baseParams,
                model: "google/gemini-3.1-flash-image:openrouter:vertex-global",
                width,
                height,
                reasoning: "fast",
            });

            expect(requests[0].resolution).toBe(expectedResolution);
            expect(requests[0].reasoning_effort).toBe("low");
        },
    );

    it("pins NanoBanana 2 Lite to 1K Vertex with no fallback", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockGeminiFetch(requests, {
            prompt_tokens: 10,
            completion_tokens: 1124,
            total_tokens: 1134,
            cost: 0.0336135,
            prompt_tokens_details: {},
            completion_tokens_details: {
                reasoning_tokens: 4,
                image_tokens: 1120,
            },
        });

        const result = await callOpenRouterGeminiImageAPI("test prompt", {
            ...baseParams,
            model: "google/gemini-3.1-flash-lite-image:openrouter:vertex-global",
            width: 1920,
            height: 1080,
            reasoning: "pro",
        });

        expect(requests).toEqual([
            {
                model: "google/gemini-3.1-flash-lite-image",
                prompt: "test prompt",
                n: 1,
                aspect_ratio: "16:9",
                seed: 42,
                provider: {
                    only: ["google-vertex/global"],
                    allow_fallbacks: false,
                },
                resolution: "1K",
                reasoning_effort: "high",
            },
        ]);
        expect(result.trackingData).toEqual({
            actualModel:
                "google/gemini-3.1-flash-lite-image:openrouter:vertex-global",
            usage: {
                promptTextTokens: 10,
                completionReasoningTokens: 4,
                completionImageTokens: 1120,
            },
        });
    });

    it("pins NanoBanana Pro to 4K AI Studio with default reasoning", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockGeminiFetch(requests, {
            prompt_tokens: 14,
            completion_tokens: 2008,
            total_tokens: 2022,
            cost: 0.240124,
            prompt_tokens_details: {},
            completion_tokens_details: {
                reasoning_tokens: 8,
                image_tokens: 2000,
            },
        });

        const result = await callOpenRouterGeminiImageAPI("test prompt", {
            ...baseParams,
            model: "google/gemini-3-pro-image:openrouter:ai-studio-global",
            width: 3840,
            height: 2160,
            reasoning: "pro",
        });

        expect(requests).toEqual([
            {
                model: "google/gemini-3-pro-image",
                prompt: "test prompt",
                n: 1,
                aspect_ratio: "16:9",
                seed: 42,
                provider: {
                    only: ["google-ai-studio/global"],
                    allow_fallbacks: false,
                },
                resolution: "4K",
            },
        ]);
        expect(result.trackingData).toEqual({
            actualModel:
                "google/gemini-3-pro-image:openrouter:ai-studio-global",
            usage: {
                promptTextTokens: 14,
                completionReasoningTokens: 8,
                completionImageTokens: 2000,
            },
        });
    });

    it("validates and inlines edit images while preserving exact combined input billing", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockGeminiFetch(requests, {
            ...geminiUsage,
            prompt_tokens: 1302,
            total_tokens: 2592,
            cost: 0.0390906,
        });

        const result = await callOpenRouterGeminiImageAPI("edit prompt", {
            ...baseParams,
            model: "google/gemini-2.5-flash-image:openrouter:vertex-global",
            width: 1280,
            height: 720,
            image: [REFERENCE_IMAGE_URL],
        });

        expect(requests[0]).toEqual({
            model: "google/gemini-2.5-flash-image",
            prompt: "edit prompt",
            n: 1,
            aspect_ratio: "16:9",
            seed: 42,
            provider: {
                only: ["google-vertex/global"],
                allow_fallbacks: false,
            },
            input_references: [
                {
                    type: "image_url",
                    image_url: { url: PNG_DATA_URI },
                },
            ],
        });
        expect(result.trackingData.usage).toEqual({
            promptTextTokens: 1302,
            completionImageTokens: 1290,
        });
    });

    it("maps input-image tokens when OpenRouter supplies the split", () => {
        expect(
            mapOpenRouterGeminiImageUsage({
                ...geminiUsage,
                prompt_tokens: 1302,
                total_tokens: 2592,
                prompt_tokens_details: { image_tokens: 1290 },
            }),
        ).toEqual({
            promptTextTokens: 12,
            promptImageTokens: 1290,
            completionImageTokens: 1290,
        });
    });

    it("rejects invalid usage instead of underbilling", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        mockGeminiFetch([], {
            prompt_tokens: 9,
            completion_tokens: 1290,
            total_tokens: 9999,
            completion_tokens_details: { image_tokens: 1290 },
        });

        await expect(
            callOpenRouterGeminiImageAPI("test prompt", {
                ...baseParams,
                model: "google/gemini-2.5-flash-image:openrouter:vertex-global",
            }),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("preserves content-policy rejections as client errors", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                data: [],
                error: {
                    message: "Image rejected by provider content policy",
                    metadata: { error_type: "content_policy_violation" },
                },
            }),
        );

        await expect(
            callOpenRouterGeminiImageAPI("test prompt", {
                ...baseParams,
                model: "google/gemini-2.5-flash-image:openrouter:vertex-global",
            }),
        ).rejects.toMatchObject({
            status: 400,
            message: "Image rejected by provider content policy",
        });
    });
});

describe("OpenRouter Seedream 4.5 Pro", () => {
    function mockSeedreamResponse(requests: Record<string, unknown>[]) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = typeof url === "string" ? url : url.toString();
                if (
                    href === REFERENCE_IMAGE_URL ||
                    href === WIDE_REFERENCE_IMAGE_URL
                ) {
                    return new Response(
                        href === WIDE_REFERENCE_IMAGE_URL ? WIDE_PNG : PNG,
                        {
                            headers: { "Content-Type": "image/png" },
                        },
                    );
                }
                if (href !== OPENROUTER_IMAGE_URL) {
                    return new Response("unexpected URL", { status: 404 });
                }
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({
                    data: [{ b64_json: PNG.toString("base64") }],
                    usage: {
                        completion_tokens: 16384,
                        cost: 0.04,
                        completion_tokens_details: { image_tokens: 16384 },
                    },
                });
            });
    }

    it("pins the Seed provider without fallbacks and preserves flat billing", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        const fetchSpy = mockSeedreamResponse(requests);

        const result = await callOpenRouterSeedreamProAPI("test prompt", {
            ...baseParams,
            model: "bytedance/seedream-4.5",
            width: 2048,
            height: 2048,
        });

        expect(fetchSpy).toHaveBeenCalledWith(
            OPENROUTER_IMAGE_URL,
            expect.objectContaining({
                method: "POST",
                headers: {
                    Authorization: "Bearer openrouter-test-key",
                    "Content-Type": "application/json",
                },
            }),
        );
        expect(requests[0]).toEqual({
            model: "bytedance-seed/seedream-4.5",
            prompt: "test prompt",
            n: 1,
            size: "2048x2048",
            provider: {
                only: ["seed"],
                allow_fallbacks: false,
            },
        });
        expect(result.buffer).toEqual(PNG);
        expect(result.trackingData).toEqual({
            actualModel: "bytedance/seedream-4.5",
            usage: {
                completionImageTokens: 1,
                totalTokenCount: 1,
            },
        });
    });

    it("uses the 4K tier above 2048px and preserves explicit aspect ratios", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockSeedreamResponse(requests);

        await callOpenRouterSeedreamProAPI("wide prompt", {
            ...baseParams,
            model: "bytedance/seedream-4.5",
            width: 4096,
            height: 2304,
            aspectRatio: "16:9",
        });

        expect(requests[0]).toMatchObject({
            resolution: "4K",
            aspect_ratio: "16:9",
        });
    });

    // /models publishes this list and the gateway rejects the rest, so each
    // published ratio must still reach OpenRouter.
    it.each([...IMAGE_SERVICES["bytedance/seedream-4.5"].aspectRatios])(
        "accepts the published aspect ratio %s",
        async (aspectRatio) => {
            syncImageEnv(
                {
                    OPENROUTER_API_KEY: "openrouter-test-key",
                } as CloudflareBindings,
                ["OPENROUTER_API_KEY"],
            );
            const requests: Record<string, unknown>[] = [];
            mockSeedreamResponse(requests);

            await callOpenRouterSeedreamProAPI("test prompt", {
                ...baseParams,
                model: "bytedance/seedream-4.5",
                aspectRatio,
            });

            expect(requests).toHaveLength(1);
        },
    );

    it("inlines all reference images and matches their aspect ratio automatically", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockSeedreamResponse(requests);

        await callOpenRouterSeedreamProAPI("edit prompt", {
            ...baseParams,
            model: "bytedance/seedream-4.5",
            image: [WIDE_REFERENCE_IMAGE_URL, REFERENCE_IMAGE_URL],
        });

        expect(requests[0]).toMatchObject({
            size: "2560x1440",
            input_references: [
                {
                    type: "image_url",
                    image_url: { url: WIDE_PNG_DATA_URI },
                },
                {
                    type: "image_url",
                    image_url: { url: PNG_DATA_URI },
                },
            ],
        });
    });

    it("rejects the unsupported 9:21 ratio", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const params = {
            ...baseParams,
            model: "bytedance/seedream-4.5",
        } satisfies ImageParams;

        await expect(
            callOpenRouterSeedreamProAPI("test", {
                ...params,
                aspectRatio: "9:21",
            }),
        ).rejects.toMatchObject({ status: 400 });
    });
});

describe("OpenRouter Recraft Pro Vector fallback", () => {
    it("pins Recraft, preserves SVG output, and uses the exact Pro Vector model ID", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const calls: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            if (String(url) !== OPENROUTER_IMAGE_URL) {
                return new Response("unexpected URL", { status: 404 });
            }
            calls.push(JSON.parse(init?.body as string));
            return Response.json({
                data: [
                    {
                        b64_json: Buffer.from("<svg/>").toString("base64"),
                        media_type: "image/svg+xml",
                    },
                ],
                usage: { cost: 0.3 },
            });
        });
        const result = await callOpenRouterRecraftProVectorAPI("logo", {
            ...baseParams,
            model: "recraft/recraft-v4.1-pro-vector:openrouter",
        });
        expect(calls[0]).toMatchObject({
            model: "recraft/recraft-v4.1-pro-vector",
            provider: { only: ["recraft"], allow_fallbacks: false },
        });
        expect(result.mimeType).toBe("image/svg+xml");
        expect(result.buffer.toString()).toBe("<svg/>");
        expect(result.trackingData).toMatchObject({
            actualModel: "recraft/recraft-v4.1-pro-vector:openrouter",
            usage: { completionImageTokens: 1 },
        });
    });
});

describe("OpenRouter Recraft vector", () => {
    const svg =
        '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';

    function mockRecraftResponse(
        requests: Record<string, unknown>[],
        mediaType: string | null = "image/svg+xml",
    ) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = typeof url === "string" ? url : url.toString();
                if (href !== OPENROUTER_IMAGE_URL) {
                    return new Response("unexpected URL", { status: 404 });
                }
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({
                    data: [
                        {
                            b64_json: Buffer.from(svg).toString("base64"),
                            ...(mediaType ? { media_type: mediaType } : {}),
                        },
                    ],
                    usage: {
                        prompt_tokens: 0,
                        completion_tokens: 4175,
                        total_tokens: 4175,
                        cost: 0.08,
                    },
                });
            });
    }

    it("pins Recraft without fallbacks and tracks the fixed output fee", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        const fetchSpy = mockRecraftResponse(requests);

        const result = await callOpenRouterRecraftVectorAPI("vector prompt", {
            ...baseParams,
            model: "recraft/recraft-v4.1-vector",
            width: 1280,
            height: 720,
        });

        expect(fetchSpy).toHaveBeenCalledWith(
            OPENROUTER_IMAGE_URL,
            expect.objectContaining({
                method: "POST",
                headers: {
                    Authorization: "Bearer openrouter-test-key",
                    "Content-Type": "application/json",
                },
            }),
        );
        expect(requests[0]).toEqual({
            model: "recraft/recraft-v4.1-vector",
            prompt: "vector prompt",
            n: 1,
            provider: {
                only: ["recraft"],
                allow_fallbacks: false,
            },
            aspect_ratio: "16:9",
        });
        expect(result.buffer.toString()).toBe(svg);
        expect(result.mimeType).toBe("image/svg+xml");
        expect(result.trackingData).toEqual({
            actualModel: "recraft/recraft-v4.1-vector",
            usage: { completionImageTokens: 1 },
        });
    });

    it("forwards one reference image without adding an input fee", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockRecraftResponse(requests);

        const result = await callOpenRouterRecraftVectorAPI("edit prompt", {
            ...baseParams,
            model: "recraft/recraft-v4.1-vector",
            image: ["https://example.com/input.svg"],
        });

        expect(requests[0]).toEqual({
            model: "recraft/recraft-v4.1-vector",
            prompt: "edit prompt",
            n: 1,
            provider: {
                only: ["recraft"],
                allow_fallbacks: false,
            },
            aspect_ratio: "1:1",
            input_references: [
                {
                    type: "image_url",
                    image_url: { url: "https://example.com/input.svg" },
                },
            ],
        });
        expect(result.trackingData.usage).toEqual({
            completionImageTokens: 1,
        });
    });

    it("maps a 3:2 size to a ratio Recraft accepts", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const requests: Record<string, unknown>[] = [];
        mockRecraftResponse(requests);

        // Recraft rejects 3:2, the closest generic ratio to this size.
        await callOpenRouterRecraftVectorAPI("edit prompt", {
            ...baseParams,
            model: "recraft/recraft-v4.1-vector",
            width: 1536,
            height: 1024,
            image: ["https://example.com/input.png"],
        });

        expect(requests[0].aspect_ratio).toBe("4:3");
    });

    it.each([null, "image/png"])(
        "rejects an unsupported %s response media type",
        async (mediaType) => {
            syncImageEnv(
                {
                    OPENROUTER_API_KEY: "openrouter-test-key",
                } as CloudflareBindings,
                ["OPENROUTER_API_KEY"],
            );
            mockRecraftResponse([], mediaType);

            await expect(
                callOpenRouterRecraftVectorAPI("vector prompt", {
                    ...baseParams,
                    model: "recraft/recraft-v4.1-vector",
                }),
            ).rejects.toMatchObject({
                status: 502,
                requestUrl: new URL(OPENROUTER_IMAGE_URL),
            });
        },
    );

    it("preserves provider capacity responses as retryable 429 errors", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json(
                {
                    error: {
                        message: "Recraft upstream returned 429",
                        code: 429,
                    },
                },
                { status: 429 },
            ),
        );

        await expect(
            callOpenRouterRecraftVectorAPI("vector prompt", {
                ...baseParams,
                model: "recraft/recraft-v4.1-vector",
            }),
        ).rejects.toMatchObject({
            status: 429,
            upstreamStatus: 429,
            responseBody: JSON.stringify({
                error: { message: "Recraft upstream returned 429", code: 429 },
            }),
            requestUrl: new URL(OPENROUTER_IMAGE_URL),
        });
    });
});

describe("OpenRouter Recraft Flash", () => {
    const flashParams: ImageParams = {
        ...baseParams,
        model: "recraft/recraft-v4.1-flash:openrouter",
    };

    function mockFlashResponse(
        requests: Record<string, unknown>[],
        mediaType: string | null = "image/png",
    ) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = typeof url === "string" ? url : url.toString();
                if (href !== OPENROUTER_IMAGE_URL) {
                    return new Response("unexpected URL", { status: 404 });
                }
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({
                    data: [
                        {
                            b64_json: PNG.toString("base64"),
                            ...(mediaType ? { media_type: mediaType } : {}),
                        },
                    ],
                    usage: {
                        prompt_tokens: 0,
                        completion_tokens: 4175,
                        total_tokens: 4175,
                        cost: 0.007,
                    },
                });
            });
    }

    function useOpenRouterKey() {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
    }

    it("pins Recraft without fallbacks and tracks the fixed output fee", async () => {
        useOpenRouterKey();
        const requests: Record<string, unknown>[] = [];
        mockFlashResponse(requests);

        const result = await callOpenRouterRecraftFlashAPI("a flash prompt", {
            ...flashParams,
            width: 1280,
            height: 720,
            dimensionsExplicit: true,
        });

        expect(requests[0]).toEqual({
            model: "recraft/recraft-v4.1-flash",
            prompt: "a flash prompt",
            n: 1,
            aspect_ratio: "16:9",
            provider: {
                only: ["recraft"],
                allow_fallbacks: false,
            },
        });
        expect(result.buffer).toEqual(PNG);
        expect(result.trackingData).toEqual({
            actualModel: "recraft/recraft-v4.1-flash:openrouter",
            usage: { completionImageTokens: 1 },
        });
    });

    it.each([
        [undefined, "1:1"],
        ["4:3", "4:3"],
        ["9:16", "9:16"],
        ["adaptive", "auto"],
    ] as const)(
        "resolves aspectRatio %s to %s when dimensions are not explicit",
        async (aspectRatio, expected) => {
            useOpenRouterKey();
            const requests: Record<string, unknown>[] = [];
            mockFlashResponse(requests);

            await callOpenRouterRecraftFlashAPI("aspect ratio", {
                ...flashParams,
                aspectRatio,
            });

            expect(requests[0].aspect_ratio).toBe(expected);
        },
    );

    it("maps a content-policy rejection to a 400", async () => {
        useOpenRouterKey();
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                error: { message: "Prompt rejected by content policy" },
            }),
        );

        await expect(
            callOpenRouterRecraftFlashAPI("blocked", flashParams),
        ).rejects.toMatchObject({ status: 400 });
    });
});

describe("OpenRouter Qwen Image 3 Pro", () => {
    const qwenParams: ImageParams = {
        ...baseParams,
        model: "qwen/qwen-image-3:openrouter",
    };

    function mockQwen(
        requests: Record<string, unknown>[],
        usage: { cost?: number } | null = { cost: 0.04 },
    ) {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href !== OPENROUTER_IMAGE_URL) {
                return new Response("unexpected URL", { status: 404 });
            }
            requests.push(
                JSON.parse(init?.body as string) as Record<string, unknown>,
            );
            return Response.json({
                data: [{ b64_json: PNG.toString("base64") }],
                usage: usage ?? undefined,
            });
        });
    }

    it("sends the primary's checkpoint and size, pinned to Alibaba, and bills OpenRouter's cost", async () => {
        const requests: Record<string, unknown>[] = [];
        mockQwen(requests);

        const result = await callOpenRouterQwenImage3API(
            "A poster reading BUILD",
            qwenParams,
        );

        expect(requests[0]).toEqual({
            model: "qwen/qwen-image-3-pro",
            prompt: "A poster reading BUILD",
            n: 1,
            seed: 42,
            size: "1024x1024",
            provider: { only: ["alibaba"], allow_fallbacks: false },
        });
        expect(result.trackingData).toEqual({
            actualModel: "qwen/qwen-image-3:openrouter",
            providerBilling: { units: 0.04, unitCost: 1.055 },
            usage: { completionImageTokens: 1 },
        });
    });

    it.each([
        [{ aspectRatio: "16:9" as const }, "1376x768"],
        [{ aspectRatio: "21:9" as const }, "1568x672"],
        [{ width: 2048, height: 2048, dimensionsExplicit: true }, "2048x2048"],
        [{ width: 1000, height: 700, dimensionsExplicit: true }, "1000x700"],
    ])("requests the size the primary would (%j)", async (overrides, size) => {
        const requests: Record<string, unknown>[] = [];
        mockQwen(requests);

        await callOpenRouterQwenImage3API("size", {
            ...qwenParams,
            ...overrides,
        });

        expect(requests[0].size).toBe(size);
    });

    it.each([1, 3])(
        "sends %i reference image(s) and meters each",
        async (count) => {
            const requests: Record<string, unknown>[] = [];
            mockQwen(requests);

            const result = await callOpenRouterQwenImage3API("edit", {
                ...qwenParams,
                image: Array(count).fill(PNG_DATA_URI),
            });

            expect(requests[0].input_references).toEqual(
                Array(count).fill({
                    type: "image_url",
                    image_url: { url: PNG_DATA_URI },
                }),
            );
            expect(result.trackingData?.usage).toEqual({
                promptImageTokens: count,
                completionImageTokens: 1,
            });
        },
    );

    it("rejects a response without a positive OpenRouter cost", async () => {
        mockQwen([], { cost: 0 });

        await expect(
            callOpenRouterQwenImage3API("no receipt", qwenParams),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("sends the Pro checkpoint at the requested size, pinned to Alibaba, and bills OpenRouter's cost", async () => {
        const requests: Record<string, unknown>[] = [];
        mockQwen(requests, { cost: 0.046 });

        const result = await callOpenRouterQwenImage21ProAPI("A lighthouse", {
            ...qwenParams,
            model: "qwen/qwen-image-2.1-pro:openrouter",
            width: 1280,
            height: 720,
        });

        expect(requests[0]).toEqual({
            model: "qwen/qwen-image-2.1-pro",
            prompt: "A lighthouse",
            n: 1,
            seed: 42,
            size: "1280x720",
            provider: { only: ["alibaba"], allow_fallbacks: false },
        });
        expect(result.trackingData).toEqual({
            actualModel: "qwen/qwen-image-2.1-pro:openrouter",
            providerBilling: { units: 0.046, unitCost: 1.055 },
            usage: { completionImageTokens: 1 },
        });
    });

    it("sends Pro reference images without metering them, since OpenRouter's cost includes them", async () => {
        const requests: Record<string, unknown>[] = [];
        mockQwen(requests, { cost: 0.046 });

        const result = await callOpenRouterQwenImage21ProAPI("edit", {
            ...qwenParams,
            model: "qwen/qwen-image-2.1-pro:openrouter",
            image: Array(2).fill(PNG_DATA_URI),
        });

        expect(requests[0].input_references).toHaveLength(2);
        expect(result.trackingData?.usage).toEqual({
            completionImageTokens: 1,
        });
    });
});

describe("OpenRouter Riverflow 2.7 Pro", () => {
    const model = "sourceful/riverflow-v2.7-pro";
    const params: ImageParams = {
        model,
        width: 1024,
        height: 1024,
        dimensionsExplicit: false,
        seed: 42,
        safe: false,
        quality: "medium",
        image: [],
        transparent: false,
        reasoning: "balanced",
    } as ImageParams;

    afterEach(() => vi.restoreAllMocks());

    function mockRiverflow(cost?: number) {
        syncImageEnv({ OPENROUTER_API_KEY: "test" } as CloudflareBindings, [
            "OPENROUTER_API_KEY",
        ]);
        const requests: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
            requests.push(JSON.parse(String(init?.body)));
            return Response.json({
                data: [{ b64_json: PNG.toString("base64") }],
                usage: { cost },
            });
        });
        return requests;
    }

    it("passes reference URLs through and keeps their shape", async () => {
        const requests = mockRiverflow(0.13);
        await callOpenRouterRiverflowAPI("test prompt", {
            ...params,
            image: [REFERENCE_IMAGE_URL],
        });
        expect(requests).toEqual([
            {
                model,
                prompt: "test prompt",
                n: 1,
                resolution: "1K",
                aspect_ratio: "auto",
                provider: { only: ["sourceful"], allow_fallbacks: false },
                input_references: [
                    {
                        type: "image_url",
                        image_url: { url: REFERENCE_IMAGE_URL },
                    },
                ],
            },
        ]);
    });

    it("requests a transparent 4K PNG", async () => {
        const requests = mockRiverflow(0.17);
        await callOpenRouterRiverflowAPI("test prompt", {
            ...params,
            width: 1280,
            height: 720,
            dimensionsExplicit: true,
            resolution: "4k",
            transparent: true,
        });
        expect(requests[0]).toMatchObject({
            resolution: "4K",
            aspect_ratio: "16:9",
            background: "transparent",
            output_format: "png",
        });
    });

    it("bills the reported cost plus the fee, above the list price", async () => {
        mockRiverflow(0.21);
        const result = await callOpenRouterRiverflowAPI("test prompt", params);
        const billing = calculateUsageBilling({
            model,
            usage: result.trackingData?.usage ?? {},
            servedBy: IMAGE_SERVICES[model],
            input: {
                providerBilling: result.trackingData?.providerBilling,
            },
        });
        expect(billing.price.totalPrice).toBeCloseTo(0.22155, 8);
    });

    it("rejects a response without a cost", async () => {
        mockRiverflow(undefined);
        await expect(
            callOpenRouterRiverflowAPI("test prompt", params),
        ).rejects.toThrow("invalid image billing usage");
    });
});
