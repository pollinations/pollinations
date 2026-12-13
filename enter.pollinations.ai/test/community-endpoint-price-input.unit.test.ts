import {
    communityEndpointPriceFieldsForModality,
    MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS,
    MIN_COMMUNITY_PRICE_PER_TOKEN,
} from "@shared/community-endpoints.ts";
import { describe, expect, it } from "vitest";
import {
    basePriceKeysForModality,
    formWithVisiblePrices,
    hasValidVisibleFormPrices,
} from "../frontend/src/components/community-endpoints/price-table.tsx";
import {
    emptyForm,
    formPriceToStoredPrice,
    isValidPriceInput,
    pricePerMillionToPerToken,
    storedPriceToFormValue,
    toEndpointPayload,
} from "../frontend/src/components/community-endpoints/types.ts";

describe("community endpoint price input", () => {
    it("preserves saved public prices when saving a private model title", () => {
        const form = {
            ...emptyForm,
            visibility: "private" as const,
            title: "Model",
            promptTextPrice: "2",
            completionTextPrice: "6",
        };
        // Private models are free at runtime, but retain saved public pricing.
        // The dialog hides their price fields and submits through this chain.
        const payload = toEndpointPayload(
            formWithVisiblePrices(
                { ...form, title: "Renamed Model" },
                new Set(),
            ),
        );

        expect(payload).toMatchObject({
            title: "Renamed Model",
            promptTextPrice: 0.000002,
            completionTextPrice: 0.000006,
        });
    });

    it("allows publishing embeddings with only an input-token price", () => {
        const visiblePriceKeys = new Set(basePriceKeysForModality("embedding"));

        expect([...visiblePriceKeys]).toEqual(["promptTextPrice"]);
        expect(
            hasValidVisibleFormPrices(
                { ...emptyForm, modality: "embedding" },
                visiblePriceKeys,
            ),
        ).toBe(true);
    });

    it("accepts free and minimum prices", () => {
        expect(isValidPriceInput("")).toBe(true);
        expect(isValidPriceInput("0")).toBe(true);
        expect(
            isValidPriceInput(String(MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS)),
        ).toBe(true);
        expect(
            pricePerMillionToPerToken(
                String(MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS),
            ),
        ).toBe(MIN_COMMUNITY_PRICE_PER_TOKEN);
    });

    it("rejects positive prices below the minimum and malformed values", () => {
        expect(
            isValidPriceInput(
                String(MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS / 10),
            ),
        ).toBe(false);
        expect(isValidPriceInput("-1")).toBe(false);
        expect(isValidPriceInput("0,1")).toBe(false);
        expect(isValidPriceInput("not-a-price")).toBe(false);
    });

    it("converts prices between per-token storage and per-million input", () => {
        expect(formPriceToStoredPrice("30")).toBe(0.00003);
        expect(storedPriceToFormValue(0.00003)).toBe("30");
    });

    it("keeps fixed per-image prices unscaled", () => {
        expect(formPriceToStoredPrice("0.03", "image")).toBe(0.03);
        expect(storedPriceToFormValue(0.03, "image")).toBe("0.03");
        expect(isValidPriceInput("0.000000001", "image")).toBe(true);
    });

    it("rejects prices above each field's cap", () => {
        for (const field of [
            ...communityEndpointPriceFieldsForModality("text"),
            ...communityEndpointPriceFieldsForModality("image"),
            ...communityEndpointPriceFieldsForModality("image", "tokens"),
            ...communityEndpointPriceFieldsForModality("transcription"),
            ...communityEndpointPriceFieldsForModality("video"),
            ...communityEndpointPriceFieldsForModality("speech"),
            ...communityEndpointPriceFieldsForModality("embedding"),
        ]) {
            const valid = (value: number) =>
                isValidPriceInput(String(value), field.priceUnit, field.max);
            expect(valid(field.max)).toBe(true);
            expect(valid(field.max * 1.01)).toBe(false);
        }
    });

    it("keeps per-second audio prices unscaled", () => {
        expect(formPriceToStoredPrice("0.0000445", "second")).toBe(0.0000445);
        expect(storedPriceToFormValue(0.0000445, "second")).toBe("0.0000445");
        expect(isValidPriceInput("0.0000445", "second")).toBe(true);
        // Per-second rates are tiny; the per-million floor must not apply.
        expect(isValidPriceInput("0.0000000000001", "second")).toBe(true);
    });

    it("keeps video-second prices unscaled", () => {
        expect(formPriceToStoredPrice("0.08", "video_second")).toBe(0.08);
        expect(storedPriceToFormValue(0.08, "video_second")).toBe("0.08");
    });
});
