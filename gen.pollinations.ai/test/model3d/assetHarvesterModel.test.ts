import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncModel3dEnvironment } from "../../src/model3d/env.ts";
import { mediaHeaders } from "../../src/model3d/handler.ts";
import { callAssetHarvester } from "../../src/model3d/models/assetHarvesterModel.ts";
import type { Model3dParams } from "../../src/model3d/params.ts";

beforeEach(() => {
    syncModel3dEnvironment({
        ...env,
        INFERENCEPORT_API_KEY: "ip_test_token",
    } as CloudflareBindings);
});

afterEach(() => {
    vi.restoreAllMocks();
});

function params(): Model3dParams {
    return {
        model: "nvidia/asset-harvester",
        resolution: "low",
        image: ["https://example.com/ref.jpg"],
        safe: false,
    };
}

function mockAsyncSuccess(plyB64 = "cGx5X2RhdGE=", cost?: number) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
            Response.json(
                { job_id: "job_456", status: "pending" },
                { status: 202 },
            ),
        )
        .mockResolvedValueOnce(
            Response.json({
                job_id: "job_456",
                status: "completed",
                data: [{ model_ply_b64_bytes: plyB64 }],
                usage: { payg_credits_charged: cost },
            }),
        );
}

describe("callAssetHarvester", () => {
    it("preserves the completed job's charge through the billing headers", async () => {
        mockAsyncSuccess("cGx5X2RhdGE=", 0.043);
        const result = await callAssetHarvester(params());
        const headers = mediaHeaders("", params(), result);

        expect(headers.get("x-usage-provider-billable-units")).toBe("0.043");
        expect(headers.get("x-usage-provider-unit-cost")).toBe("1");
        expect(headers.get("x-usage-completion-image-tokens")).toBe("1");
    });

    it("bills the charge when the PLY is missing or not base64", async () => {
        for (const ply of ["", "!!!"]) {
            mockAsyncSuccess(ply, 0.043);
            await expect(callAssetHarvester(params())).rejects.toMatchObject({
                billedPricingInput: {
                    providerBilling: { units: 0.043, unitCost: 1 },
                },
            });
        }
    });

    it("rejects invalid provider charges", async () => {
        mockAsyncSuccess("cGx5X2RhdGE=", -1);
        await expect(callAssetHarvester(params())).rejects.toThrow(
            "invalid charge",
        );
    });

    it("uses the async API and correct inferenceport model name", async () => {
        const fetchSpy = mockAsyncSuccess();

        await callAssetHarvester(params());

        const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
        expect(url).not.toContain("sync=true");
        const body = JSON.parse(init.body as string);
        expect(body.model).toBe("asset-harvester");
    });

    it("returns a PLY buffer from the completed job", async () => {
        mockAsyncSuccess();

        const result = await callAssetHarvester(params());

        expect(result.contentType).toBe("model/ply");
        expect(result.buffer.length).toBeGreaterThan(0);
    });

    it("throws when no image is provided", async () => {
        await expect(
            callAssetHarvester({
                model: "nvidia/asset-harvester",
                resolution: "low",
                image: [],
                safe: false,
            }),
        ).rejects.toBeTruthy();
    });

    it("throws when no PLY output is returned", async () => {
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
                Response.json(
                    { job_id: "job_no_ply", status: "pending" },
                    { status: 202 },
                ),
            )
            .mockResolvedValueOnce(
                Response.json({
                    job_id: "job_no_ply",
                    status: "completed",
                    data: [{}],
                }),
            );

        await expect(callAssetHarvester(params())).rejects.toBeTruthy();
    });

    it("does not forward seed", async () => {
        const fetchSpy = mockAsyncSuccess();

        await callAssetHarvester({ ...params(), seed: 12345 });

        const body = JSON.parse(
            (fetchSpy.mock.calls[0] as [string, RequestInit])[1].body as string,
        );
        expect(body.seed).toBeUndefined();
    });
});
