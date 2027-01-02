import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callFlux3VercelAPI,
    callFlux31VercelAPI,
} from "../../src/image/models/flux31VercelModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const params = {
    model: "black-forest-labs/flux-3-1-image",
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

function mockGateway(cost: unknown = "0.01125") {
    syncImageEnv(
        { AI_GATEWAY_API_KEY: "gateway-test-key" } as CloudflareBindings,
        ["AI_GATEWAY_API_KEY"],
    );
    return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        Response.json({
            images: [Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")],
            providerMetadata: { gateway: { cost } },
        }),
    );
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("FLUX 3.1 Image via Vercel", () => {
    // BFL bills by output megapixels, so no shape may exceed its tier.
    it.each([
        [undefined, undefined, 1024, 1024, "1024x1024"],
        ["1k", "16:9", 1024, 1024, "1360x768"],
        ["2k", undefined, 1280, 720, "2720x1536"],
        ["4k", "9:21", 1024, 1024, "2672x6256"],
    ] as const)(
        "keeps %s %s inside its price tier",
        async (resolution, aspectRatio, width, height, size) => {
            const fetch = mockGateway();
            await callFlux31VercelAPI("test", {
                ...params,
                resolution,
                aspectRatio,
                width,
                height,
            });
            const [url, init] = fetch.mock.calls[0];
            expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/image-model");
            expect(new Headers(init?.headers).get("ai-model-id")).toBe(
                "bfl/flux-3.1-image",
            );
            expect(JSON.parse(init?.body as string)).toMatchObject({
                size,
                providerOptions: {
                    gateway: { only: ["bfl"] },
                    blackForestLabs: { mode: "fast" },
                },
            });
        },
    );

    it("matches the first reference's shape and sends every reference", async () => {
        const fetch = mockGateway();
        const png = Buffer.alloc(24);
        png.set([137, 80, 78, 71, 13, 10, 26, 10]);
        png.writeUInt32BE(1024, 16);
        png.writeUInt32BE(512, 20);
        const reference = `data:image/png;base64,${png.toString("base64")}`;
        await callFlux31VercelAPI("edit", {
            ...params,
            image: Array.from({ length: 10 }, () => reference),
            aspectRatio: "adaptive",
        });
        const body = JSON.parse(fetch.mock.calls[0][1]?.body as string);
        expect(body.files).toHaveLength(10);
        expect(body.size).toBe("1440x720");
    });

    it("bills the gateway receipt and rejects a missing one", async () => {
        mockGateway();
        const result = await callFlux31VercelAPI("test", params);
        expect(result.mimeType).toBe("image/jpeg");
        expect(result.trackingData.providerBilling).toEqual({
            units: 0.01125,
            unitCost: 1,
        });
        for (const cost of [null, "", "0", "x"]) {
            vi.restoreAllMocks();
            mockGateway(cost);
            await expect(
                callFlux31VercelAPI("test", params),
            ).rejects.toMatchObject({ status: 502 });
        }
    });
});

describe("FLUX.3 Image via Vercel", () => {
    // BFL ignores size for this model, so the tier and ratio must be explicit.
    it.each([
        [undefined, undefined, 1280, 720, "1k", "16:9"],
        ["2k", "9:21", 1024, 1024, "2k", "9:21"],
        ["1k", "adaptive", 1024, 1024, "1k", undefined],
    ] as const)(
        "sends %s %s as an explicit tier and ratio",
        async (resolution, aspectRatio, width, height, tier, ratio) => {
            const fetch = mockGateway("0.048");
            const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
            const reference = `data:image/png;base64,${png.toString("base64")}`;
            const result = await callFlux3VercelAPI("test", {
                ...params,
                model: "black-forest-labs/flux-3-image",
                image: [reference, reference],
                resolution,
                aspectRatio,
                width,
                height,
            });
            const [, init] = fetch.mock.calls[0];
            expect(new Headers(init?.headers).get("ai-model-id")).toBe(
                "bfl/flux-3-image",
            );
            const body = JSON.parse(init?.body as string);
            expect(body.size).toBeUndefined();
            expect(body.aspectRatio).toBe(ratio);
            expect(body.files).toHaveLength(2);
            expect(body.providerOptions).toEqual({
                gateway: { only: ["bfl"] },
                blackForestLabs: { resolution: tier },
            });
            expect(result.trackingData).toMatchObject({
                actualModel: "black-forest-labs/flux-3-image",
                providerBilling: { units: 0.048, unitCost: 1 },
            });
        },
    );
});
