import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callFalMiniMaxH3Image } from "../../src/image/models/falMiniMaxH3Image.ts";
import type { ImageParams } from "../../src/image/params.ts";

const baseParams: ImageParams = {
    model: "minimax/minimax-h3-image",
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

beforeEach(() => {
    process.env.FAL_KEY = "fal_test_key";
});

afterEach(() => {
    delete process.env.FAL_KEY;
    vi.unstubAllGlobals();
});

describe("callFalMiniMaxH3Image", () => {
    it("rejects a null fal.run body as a typed 502", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response("null", {
                    status: 200,
                    headers: { "x-fal-billable-units": "10" },
                }),
            ),
        );

        await expect(
            callFalMiniMaxH3Image("a sign reading OPEN", baseParams),
        ).rejects.toMatchObject({ status: 502, upstreamStatus: 502 });
    });
});
