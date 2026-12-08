import { AUDIO_SERVICES } from "@shared/registry/audio.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { describe, expect, it } from "vitest";

// A fallback route that overrides `cost` with its own provider's list sheet
// must not inherit the parent's Azure/promo priceMultiplier: the fallback
// provider charges list, so servedPrice (and the effective-prices snapshot)
// under-reports by the inherited discount. Issue 47 pinned the text-family
// instances; these five post-sweep legs are the same class: the mistral
// direct leg (mistral-large-4:mistral), the three MAI Vercel legs
// (transcribe-2, voice-2.1, voice-2.1-flash), and the MAI image OpenRouter
// leg — all define their own full-rate cost sheets while inheriting the
// Azure parents' 0.75.
const OWN_COST_LEGS = [
    ["text", "mistralai/mistral-large-4:mistral"],
    ["audio", "microsoft/mai-transcribe-2:vercel"],
    ["audio", "microsoft/mai-voice-2.1:vercel"],
    ["audio", "microsoft/mai-voice-2.1-flash:vercel"],
    ["image", "microsoft/mai-image-2.6-flash:openrouter"],
] as const;

const registries = {
    text: TEXT_SERVICES,
    audio: AUDIO_SERVICES,
    image: IMAGE_SERVICES,
} as const;

type SheetEntry = {
    priceMultiplier?: number;
    cost?: Record<string, number | undefined>;
};

function entryOf(family: keyof typeof registries, route: string): SheetEntry {
    const registry = registries[family] as Record<string, SheetEntry>;
    return registry[route];
}

function parentOf(route: string) {
    return route.split(":")[0];
}

describe("fallback multiplier parity — post-sweep legs (issue 153)", () => {
    it.each(OWN_COST_LEGS)(
        "serves %s %s at list rates, not the parent's discount",
        (family, route) => {
            const fallback = entryOf(family, route);
            const parent = entryOf(family, parentOf(route));
            // The premise: the parent carries a non-1 multiplier and the
            // route overrides cost with its own provider's list sheet.
            expect(parent.priceMultiplier).not.toBe(1);
            expect(fallback.cost).toBeDefined();
            expect(fallback.priceMultiplier).toBe(1);
        },
    );

    it("records servedPrice at cost for a request served by the MAI image OpenRouter leg", () => {
        const fallback = IMAGE_SERVICES["microsoft/mai-image-2.6-flash:openrouter"];
        const parent = IMAGE_SERVICES["microsoft/mai-image-2.6-flash"];
        const billing = calculateUsageBilling({
            model: "microsoft/mai-image-2.6-flash",
            usage: {
                promptTextTokens: 100,
                promptImageTokens: 1_000,
                completionImageTokens: 1,
            },
            servedBy: fallback,
            quotedBy: parent,
        });
        // The route serves at OpenRouter list rates (fee-inclusive sheet);
        // servedPrice must not inherit the Azure 0.75 discount
        // (pre-fix: 0.75 × cost).
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });

    it("records servedPrice at cost for a request served by the mistral direct leg", () => {
        const fallback = TEXT_SERVICES["mistralai/mistral-large-4:mistral"];
        const parent = TEXT_SERVICES["mistralai/mistral-large-4"];
        const billing = calculateUsageBilling({
            model: "mistralai/mistral-large-4",
            usage: {
                promptTextTokens: 100_000,
                completionTextTokens: 50_000,
            },
            servedBy: fallback,
            quotedBy: parent,
        });
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });
});
