import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callXaiImageAPI } from "../../src/image/models/xaiModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const XAI_GENERATE_URL = "https://api.x.ai/v1/images/generations";
const XAI_EDITS_URL = "https://api.x.ai/v1/images/edits";
const IMAGE_URL = "https://image.example.com/xai-output.png";

interface XaiRequest {
    url: string;
    body: Record<string, unknown>;
}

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

function mockXaiFetch(requests: XaiRequest[]) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();

            if (href === XAI_GENERATE_URL || href === XAI_EDITS_URL) {
                const body = JSON.parse(init?.body as string) as Record<
                    string,
                    unknown
                >;
                requests.push({ url: href, body });
                return new Response(
                    JSON.stringify({ data: [{ url: IMAGE_URL }] }),
                    { status: 200 },
                );
            }

            if (href === IMAGE_URL) {
                return new Response(new Uint8Array([1, 2, 3]), {
                    status: 200,
                    headers: { "Content-Type": "image/png" },
                });
            }

            return new Response("unexpected URL", { status: 404 });
        });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("xaiModel usage accounting", () => {
    it("tracks only output image usage for text-to-image generations", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: XaiRequest[] = [];
        mockXaiFetch(requests);

        const result = await callXaiImageAPI("test prompt", baseParams);

        expect(requests[0].url).toBe(XAI_GENERATE_URL);
        expect(result.trackingData?.usage).toEqual({
            completionImageTokens: 1,
        });
    });

    it("tracks the xAI image input fee for edits", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: XaiRequest[] = [];
        mockXaiFetch(requests);

        const result = await callXaiImageAPI("test prompt", {
            ...baseParams,
            image: ["https://example.com/input.png"],
        });

        expect(requests[0].url).toBe(XAI_EDITS_URL);
        expect(result.trackingData?.usage).toEqual({
            promptImageTokens: 1,
            completionImageTokens: 1,
        });
    });

    it("forwards Grok Imagine Image 2.0 quality and resolution", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: XaiRequest[] = [];
        mockXaiFetch(requests);

        const result = await callXaiImageAPI(
            "test prompt",
            {
                ...baseParams,
                model: "x-ai/grok-imagine-image-2.0",
                quality: "low",
                resolution: "2k",
            },
            "grok-imagine-image-2.0",
        );

        expect(requests[0].body).toMatchObject({
            model: "grok-imagine-image-2.0",
            quality: "low",
            resolution: "2k",
        });
        expect(result.trackingData).toEqual({
            actualModel: "x-ai/grok-imagine-image-2.0",
            usage: { completionImageTokens: 1 },
        });
    });

    it("forwards an explicit aspectRatio when dimensions are not explicit", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: XaiRequest[] = [];
        mockXaiFetch(requests);

        await callXaiImageAPI("test prompt", {
            ...baseParams,
            aspectRatio: "16:9",
            dimensionsExplicit: false,
        });

        expect(requests[0].body.aspect_ratio).toBe("16:9");
    });

    it("lets explicit dimensions override aspectRatio", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: XaiRequest[] = [];
        mockXaiFetch(requests);

        await callXaiImageAPI("test prompt", {
            ...baseParams,
            width: 1920,
            height: 1080,
            aspectRatio: "9:16",
            dimensionsExplicit: true,
        });

        expect(requests[0].body.aspect_ratio).toBe("16:9");
    });

    it("forwards and bills every reference image", async () => {
        syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
            "XAI_API_KEY",
        ]);
        const requests: XaiRequest[] = [];
        mockXaiFetch(requests);
        const image = [
            "https://example.com/a.png",
            "https://example.com/b.png",
        ];

        const result = await callXaiImageAPI("test prompt", {
            ...baseParams,
            image,
        });

        expect(requests[0].body.images).toEqual(
            image.map((url) => ({ url, type: "image_url" })),
        );
        expect(result.trackingData?.usage).toEqual({
            promptImageTokens: 2,
            completionImageTokens: 1,
        });
    });
});
