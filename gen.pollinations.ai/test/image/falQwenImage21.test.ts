import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callFalQwenImageAPI } from "../../src/image/models/falQwenImageModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const GENERATE_URL = "https://fal.run/alibaba/qwen-image-2.1/text-to-image";
const EDIT_URL = "https://fal.run/alibaba/qwen-image-2.1/edit";
const OUTPUT_URL = "https://fal.media/qwen-image-2.1.png";

// Minimal PNG header used as a reference image (1024x512).
const INPUT_PNG = Buffer.alloc(24);
INPUT_PNG.set([0x89, 0x50, 0x4e, 0x47]);
INPUT_PNG.writeUInt32BE(1024, 16);
INPUT_PNG.writeUInt32BE(512, 20);
const INPUT_IMAGE = `data:image/png;base64,${INPUT_PNG.toString("base64")}`;

const baseParams: ImageParams = {
    model: "qwen/qwen-image-2.1",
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
};

interface FalRequest {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
}

function mockFal(
    requests: FalRequest[],
    {
        body,
        billableUnits = "1",
    }: { body?: unknown; billableUnits?: string | null } = {},
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
            const url = input.toString();
            if (url === GENERATE_URL || url === EDIT_URL) {
                requests.push({
                    url,
                    headers: new Headers(init?.headers),
                    body: JSON.parse(init?.body as string) as Record<
                        string,
                        unknown
                    >,
                });
                return Response.json(
                    body === undefined
                        ? { images: [{ url: OUTPUT_URL }], seed: 42 }
                        : body,
                    {
                        headers: billableUnits
                            ? { "x-fal-billable-units": billableUnits }
                            : {},
                    },
                );
            }
            if (url === OUTPUT_URL) {
                return new Response(new Uint8Array([1, 2, 3]), {
                    headers: { "Content-Type": "image/png" },
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

const callQwen21 = (prompt: string, params: ImageParams) =>
    callFalQwenImageAPI(prompt, params, "qwen/qwen-image-2.1");

beforeEach(() => {
    syncImageEnv({ FAL_KEY: "fal-test-key" } as CloudflareBindings, [
        "FAL_KEY",
    ]);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("qwenImage21Model", () => {
    it("generates one seeded PNG and bills fal's reported megapixels", async () => {
        const requests: FalRequest[] = [];
        mockFal(requests);

        const result = await callQwen21("A poster reading BUILD", baseParams);

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
            url: GENERATE_URL,
            body: {
                prompt: "A poster reading BUILD",
                image_size: { width: 1024, height: 1024 },
                prompt_expander: "none",
                enable_safety_checker: false,
                output_format: "png",
                seed: 42,
            },
        });
        expect(requests[0].body).not.toHaveProperty("guidance_scale");
        expect(requests[0].headers.get("Authorization")).toBe(
            "Key fal-test-key",
        );
        expect(result.buffer).toEqual(Buffer.from([1, 2, 3]));
        expect(result.trackingData).toEqual({
            actualModel: "qwen/qwen-image-2.1",
            usage: { completionImageTokens: 1_000_000 },
        });
    });

    it("rounds the size to multiples of 32", async () => {
        const requests: FalRequest[] = [];
        mockFal(requests);

        await callQwen21("wide", {
            ...baseParams,
            width: 1280,
            height: 720,
            dimensionsExplicit: true,
        });

        expect(requests[0].body.image_size).toEqual({
            width: 1280,
            height: 736,
        });
    });

    it.each([
        ["16:9", 1376, 768],
        ["9:16", 768, 1376],
        ["1:1", 1024, 1024],
    ] as const)(
        "resolves aspectRatio %s into a matching size when dimensions are not explicit",
        async (aspectRatio, width, height) => {
            const requests: FalRequest[] = [];
            mockFal(requests);

            await callQwen21("aspect ratio", {
                ...baseParams,
                aspectRatio,
            });

            expect(requests[0].body.image_size).toEqual({ width, height });
        },
    );

    it("ignores aspectRatio once dimensions are explicit", async () => {
        const requests: FalRequest[] = [];
        mockFal(requests);

        await callQwen21("explicit wins", {
            ...baseParams,
            width: 1280,
            height: 720,
            dimensionsExplicit: true,
            aspectRatio: "9:16",
        });

        expect(requests[0].body.image_size).toEqual({
            width: 1280,
            height: 736,
        });
    });

    it("routes edits to the edit endpoint with guidance and bills fal's reported megapixels", async () => {
        const requests: FalRequest[] = [];
        // 1 MP output plus two half-megapixel references, doubled for guidance.
        mockFal(requests, { billableUnits: "4" });

        const result = await callQwen21("edit the references", {
            ...baseParams,
            image: [INPUT_IMAGE, INPUT_IMAGE],
        });

        expect(requests[0].url).toBe(EDIT_URL);
        expect(requests[0].body.image_urls).toEqual([INPUT_IMAGE, INPUT_IMAGE]);
        expect(requests[0].body.guidance_scale).toBe(4);
        expect(result.trackingData?.usage).toEqual({
            completionImageTokens: 4_000_000,
        });
    });

    it("rejects a successful Fal response without an output image", async () => {
        mockFal([], { body: { images: [] } });

        await expect(
            callQwen21("missing output", baseParams),
        ).rejects.toMatchObject({
            status: 502,
            requestUrl: new URL(GENERATE_URL),
        });
    });

    it("rejects a null Fal response body as a typed 502", async () => {
        mockFal([], { body: null });

        await expect(callQwen21("null body", baseParams)).rejects.toMatchObject(
            {
                status: 502,
                upstreamStatus: 200,
            },
        );
    });

    it("rejects a Fal response without billable units", async () => {
        mockFal([], { billableUnits: null });

        await expect(callQwen21("unbilled", baseParams)).rejects.toMatchObject({
            status: 502,
            message: "Fal response has no billable units",
        });
    });
});

describe("FLUX.3 Image Klein on fal", () => {
    it("sends explicit sizes as given, edits to edit-image, and bills fal's units", async () => {
        const requests: FalRequest[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const url = input.toString();
                if (url === OUTPUT_URL)
                    return new Response(new Uint8Array([1]));
                requests.push({
                    url,
                    headers: new Headers(init?.headers),
                    body: JSON.parse(init?.body as string),
                });
                return Response.json(
                    { images: [{ url: OUTPUT_URL }] },
                    { headers: { "x-fal-billable-units": "4.0" } },
                );
            },
        );

        const result = await callFalQwenImageAPI(
            "edit the reference",
            {
                ...baseParams,
                model: "black-forest-labs/flux-3-image-klein",
                width: 4096,
                height: 2304,
                dimensionsExplicit: true,
                image: [INPUT_IMAGE],
            },
            "black-forest-labs/flux-3-image-klein",
        );

        expect(requests[0]).toMatchObject({
            url: "https://fal.run/blackforestlabs/flux-3/klein/edit-image",
            body: {
                image_urls: [INPUT_IMAGE],
                image_size: { width: 4096, height: 2304 },
                enable_prompt_expansion: false,
            },
        });
        expect(result.trackingData?.usage).toEqual({
            completionImageTokens: 4_000_000,
        });
    });
});
