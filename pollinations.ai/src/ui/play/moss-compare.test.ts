import { describe, expect, it } from "vitest";
import {
    buildMossCompareHref,
    MOSS_MODEL_ID,
    MOSS_PROMO_END,
    mossCompareLabel,
} from "./moss-compare";

const BEFORE_END = MOSS_PROMO_END - 1_000;

describe("buildMossCompareHref", () => {
    it("builds a prefilled MOSS play link for Flux and Z-Image runs", () => {
        for (const modelId of [
            "black-forest-labs/flux.1-schnell",
            "tongyi-mai/z-image-turbo",
        ]) {
            const href = buildMossCompareHref(
                {
                    modelId,
                    prompt: "a neon poster reading OPEN 24 HOURS",
                    seed: 42,
                    width: 1024,
                    height: 768,
                },
                { mossAvailable: true, now: BEFORE_END },
            );
            expect(href).toBeDefined();
            const url = new URL(href ?? "", "https://pollinations.ai");
            expect(url.pathname).toBe("/play");
            expect(url.searchParams.get("model")).toBe(MOSS_MODEL_ID);
            expect(url.searchParams.get("prompt")).toBe(
                "a neon poster reading OPEN 24 HOURS",
            );
            expect(url.searchParams.get("seed")).toBe("42");
            expect(url.searchParams.get("width")).toBe("1024");
            expect(url.searchParams.get("height")).toBe("768");
        }
    });

    it("omits unset optional params", () => {
        const href = buildMossCompareHref(
            {
                modelId: "tongyi-mai/z-image-turbo",
                prompt: "a red fox",
            },
            { mossAvailable: true, now: BEFORE_END },
        );
        const url = new URL(href ?? "", "https://pollinations.ai");
        expect(url.searchParams.has("seed")).toBe(false);
        expect(url.searchParams.has("width")).toBe(false);
        expect(url.searchParams.has("height")).toBe(false);
    });

    it("hides itself at and after the promo expiry", () => {
        expect(
            buildMossCompareHref(
                {
                    modelId: "tongyi-mai/z-image-turbo",
                    prompt: "a red fox",
                },
                { mossAvailable: true, now: MOSS_PROMO_END },
            ),
        ).toBeUndefined();
    });

    it("hides itself when MOSS is unavailable or unsupported for the run", () => {
        expect(
            buildMossCompareHref(
                { modelId: "tongyi-mai/z-image-turbo", prompt: "a red fox" },
                { mossAvailable: false, now: BEFORE_END },
            ),
        ).toBeUndefined();
        expect(
            buildMossCompareHref(
                {
                    modelId: "tongyi-mai/z-image-turbo",
                    prompt: "make it blue",
                    usedReferenceImage: true,
                },
                { mossAvailable: true, now: BEFORE_END },
            ),
        ).toBeUndefined();
        expect(
            buildMossCompareHref(
                { modelId: MOSS_MODEL_ID, prompt: "a red fox" },
                { mossAvailable: true, now: BEFORE_END },
            ),
        ).toBeUndefined();
    });
});

describe("mossCompareLabel", () => {
    it("shows the live price when present and valid", () => {
        expect(mossCompareLabel("0.002")).toBe("Compare on MOSS ($0.002)");
        expect(mossCompareLabel("0")).toBe("Compare on MOSS");
        expect(mossCompareLabel(undefined)).toBe("Compare on MOSS");
        expect(mossCompareLabel("not-a-number")).toBe("Compare on MOSS");
    });
});
