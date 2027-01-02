import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callOpenRouterGrokImagineImage2API } from "../../src/image/models/openRouterImageModel.ts";
import { callXaiImageAPI } from "../../src/image/models/xaiModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const XAI_GENERATE_URL = "https://api.x.ai/v1/images/generations";
const XAI_IMAGE_URL = "https://image.example.com/xai-output.png";
const OPENROUTER_IMAGE_URL = "https://openrouter.ai/api/v1/images";

const baseParams: ImageParams = {
    model: "x-ai/grok-imagine-image",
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

function mockXaiFetch(requests: Array<Record<string, unknown>>) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === XAI_GENERATE_URL) {
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({ data: [{ url: XAI_IMAGE_URL }] });
            }
            if (href === XAI_IMAGE_URL) {
                return new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "Content-Type": "image/png" },
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

function mockOpenRouterFetch(requests: Array<Record<string, unknown>>) {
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
                data: [{ b64_json: "AQID" }],
                usage: { cost: 0.05 },
            });
        });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("Grok Imagine image aspectRatio", () => {
    it("forwards 21:9 for Grok Imagine Image 2.0", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: Array<Record<string, unknown>> = [];
        mockXaiFetch(requests);

        await callXaiImageAPI(
            "test prompt",
            {
                ...baseParams,
                model: "x-ai/grok-imagine-image-2.0",
                aspectRatio: "21:9",
            },
            "grok-imagine-image-2.0",
        );

        expect(requests[0].aspect_ratio).toBe("21:9");
    });

    it.each([
        ["x-ai/grok-imagine-image", "grok-imagine-image", "21:9"],
        ["x-ai/grok-imagine-image-2.0", "grok-imagine-image-2.0", "9:21"],
    ] as const)(
        "returns a 400 for unsupported ratio %s %s",
        async (model, modelId, aspectRatio) => {
            syncImageEnv(
                { XAI_API_KEY: "xai-test-key" } as CloudflareBindings,
                ["XAI_API_KEY"],
            );
            const fetchSpy = mockXaiFetch([]);

            await expect(
                callXaiImageAPI(
                    "test prompt",
                    { ...baseParams, model, aspectRatio },
                    modelId,
                ),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetchSpy).not.toHaveBeenCalled();
        },
    );

    it("uses the reference image's shape for adaptive", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: Array<Record<string, unknown>> = [];
        mockXaiFetch(requests);

        await callXaiImageAPI(
            "test prompt",
            {
                ...baseParams,
                width: 1024,
                height: 576,
                aspectRatio: "adaptive",
            },
            "grok-imagine-image",
        );

        expect(requests[0].aspect_ratio).toBe("16:9");
    });

    it.each(["16:9", "21:9"] as const)(
        "forwards an explicit aspectRatio of %s on the OpenRouter fallback",
        async (aspectRatio) => {
            syncImageEnv(
                {
                    OPENROUTER_API_KEY: "openrouter-test-key",
                } as CloudflareBindings,
                ["OPENROUTER_API_KEY"],
            );
            const requests: Array<Record<string, unknown>> = [];
            mockOpenRouterFetch(requests);

            await callOpenRouterGrokImagineImage2API("test prompt", {
                ...baseParams,
                model: "x-ai/grok-imagine-image-2.0:openrouter",
                aspectRatio,
            });

            expect(requests[0].aspect_ratio).toBe(aspectRatio);
        },
    );

    it("returns a 400 for an unsupported ratio on the OpenRouter fallback", async () => {
        syncImageEnv(
            { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
            ["OPENROUTER_API_KEY"],
        );
        const fetchSpy = mockOpenRouterFetch([]);

        await expect(
            callOpenRouterGrokImagineImage2API("test prompt", {
                ...baseParams,
                model: "x-ai/grok-imagine-image-2.0:openrouter",
                aspectRatio: "9:21",
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
