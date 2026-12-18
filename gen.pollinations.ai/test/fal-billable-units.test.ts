import { afterEach, describe, expect, it, vi } from "vitest";
import { falUnitPrice } from "../src/image/utils/falBillableUnits.ts";

afterEach(() => vi.unstubAllGlobals());

describe("falUnitPrice", () => {
    it.each([null, [], "text", 42])(
        "rejects a non-object pricing body as a 502 upstream error: %j",
        async (payload) => {
            vi.stubGlobal(
                "fetch",
                vi.fn().mockResolvedValue(Response.json(payload)),
            );

            await expect(
                falUnitPrice("fal-ai/flux", "fal_test"),
            ).rejects.toMatchObject({
                status: 502,
                upstreamStatus: 502,
            });
        },
    );

    it("returns the USD unit price for the endpoint", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                Response.json({
                    prices: [
                        {
                            endpoint_id: "fal-ai/flux",
                            unit_price: 0.05,
                            currency: "USD",
                        },
                    ],
                }),
            ),
        );

        await expect(falUnitPrice("fal-ai/flux", "fal_test")).resolves.toBe(
            0.05,
        );
    });
});
