import { AUDIO_SERVICES } from "@shared/registry/audio.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { describe, expect, it } from "vitest";

// A fallback route that overrides `cost` with its own provider's list sheet
// must not inherit the parent's Azure/promo priceMultiplier: the fallback
// provider charges list, so servedPrice (and the effective-prices snapshot)
// under-reports by the inherited discount. Issue 47 pinned the text-family
// instances; issue 156 the five post-sweep legs (the mistral direct leg
// mistral-large-4:mistral, the three MAI Vercel legs, and the MAI image
// OpenRouter leg). Issue 164's instance is the regression upstream #21704
// introduced when it flipped the grok-4.7 parent from AWS (multiplier 1) to
// Azure startup credits (0.75): the pre-existing direct-xAI last-resort leg
// keeps its own full cash cost sheet — its own comment says it is "paid in
// cash, not Azure credits" — yet it now silently inherits the 0.75, so the
// cost ledger under-reports real cash burn by 25% on exactly the leg that
// serves when both Azure quotas are exhausted.
const OWN_COST_LEGS = [
    ["text", "mistralai/mistral-large-4:mistral"],
    ["audio", "microsoft/mai-transcribe-2:vercel"],
    ["audio", "microsoft/mai-voice-2.1:vercel"],
    ["audio", "microsoft/mai-voice-2.1-flash:vercel"],
    ["image", "microsoft/mai-image-2.6-flash:openrouter"],
    ["text", "x-ai/grok-4.7:xai"],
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

describe("fallback multiplier parity — post-sweep legs (issues 153/164)", () => {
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

    it("records servedPrice at cost for a request served by the direct-xAI grok-4.7 leg (issue 164)", () => {
        const fallback = TEXT_SERVICES["x-ai/grok-4.7:xai"];
        const parent = TEXT_SERVICES["x-ai/grok-4.7"];
        const billing = calculateUsageBilling({
            model: "x-ai/grok-4.7",
            usage: {
                promptTextTokens: 100_000,
                completionTextTokens: 50_000,
            },
            servedBy: fallback,
            quotedBy: parent,
        });
        // The leg is paid in cash at xAI list rates: servedPrice must not
        // carry the Azure parent's 0.75 (pre-fix: 0.75 x cost).
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });

    it("records servedPrice at cost on the direct-xAI leg's long-context tier (issue 164)", () => {
        const fallback = TEXT_SERVICES["x-ai/grok-4.7:xai"];
        const parent = TEXT_SERVICES["x-ai/grok-4.7"];
        const billing = calculateUsageBilling({
            model: "x-ai/grok-4.7",
            usage: {
                promptTextTokens: 250_000,
                completionTextTokens: 50_000,
            },
            servedBy: fallback,
            quotedBy: parent,
        });
        // xAI doubles all rates at 200K+ prompt tokens; the doubled cash
        // sheet must serve at cost, not 0.75 x cost (pre-fix).
        expect(billing.cost.totalCost).toBeCloseTo(
            (250_000 * 4 + 50_000 * 12) / 1_000_000,
            12,
        );
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });
});
