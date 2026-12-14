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
//
// Issue 181 sweeps the same family one step wider: the legs that do NOT
// override cost at all. A leg whose provider is a cash route (aws, openai,
// replicate) inherits the parent's sheet verbatim, and with it the parent's
// non-1 multiplier: the platform pays the sheet's face value on the cash
// route (AWS Bedrock/OpenAI API/Replicate bill list; they do not honor
// Azure startup credits), while the caller is billed the discounted
// servedPrice. Every earlier cash leg in both files pins `priceMultiplier: 1`
// (gpt-6.1-sol:aws, gpt-6-luna:aws, gpt-6.1-terra:openai, grok-4.6:aws,
// grok-4.7:xai...); these seven shipped without the pin and serve at 75%.

const OWN_COST_LEGS = [
    ["text", "mistralai/mistral-large-4:mistral"],
    ["audio", "microsoft/mai-transcribe-2:vercel"],
    ["audio", "microsoft/mai-voice-2.1:vercel"],
    ["audio", "microsoft/mai-voice-2.1-flash:vercel"],
    ["image", "microsoft/mai-image-2.6-flash:openrouter"],
    ["text", "x-ai/grok-4.7:xai"],
] as const;

const INHERITED_SHEET_CASH_LEGS = [
    ["text", "openai/gpt-6.2-astra:aws"],
    ["text", "openai/gpt-6.2-sol:aws"],
    ["image", "openai/gpt-image-2.5-flare:openai"],
    ["image", "openai/gpt-image-2.5-sunburst:openai"],
    ["image", "black-forest-labs/flux.1-kontext-pro:replicate"],
    ["image", "black-forest-labs/flux.1.1-pro:replicate"],
    ["image", "black-forest-labs/flux.2-pro:replicate"],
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
        const fallback =
            IMAGE_SERVICES["microsoft/mai-image-2.6-flash:openrouter"];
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

describe("fallback multiplier parity — inherited-sheet cash legs (issue 181)", () => {
    it.each(INHERITED_SHEET_CASH_LEGS)(
        "pins %s %s to list rates though it inherits the parent sheet",
        (family, route) => {
            const fallback = entryOf(family, route);
            const parent = entryOf(family, parentOf(route));
            // The premise: the parent carries a non-1 multiplier (Azure
            // credits) and this cash-route leg does not override cost, so
            // its servedPrice inherits the discount unless it pins 1.
            expect(parent.priceMultiplier).not.toBe(1);
            // The cash-route convention every sibling leg already follows.
            expect(fallback.priceMultiplier).toBe(1);
        },
    );

    it("bills the gpt-6.2-astra AWS leg at the sheet, not 0.75x of it", () => {
        const fallback = TEXT_SERVICES["openai/gpt-6.2-astra:aws"];
        const parent = TEXT_SERVICES["openai/gpt-6.2-astra"];
        const billing = calculateUsageBilling({
            model: "openai/gpt-6.2-astra",
            usage: {
                promptTextTokens: 100_000,
                completionTextTokens: 10_000,
            },
            servedBy: fallback,
            quotedBy: parent,
        });
        // AWS Bedrock bills the sheet's face value for this model: $8/M in,
        // $40/M out => $1.20 per request. Pre-fix servedPrice: $0.90, so
        // every served request under-reports by $0.30 (25%).
        expect(billing.cost.totalCost).toBeCloseTo(
            (100_000 * 8 + 10_000 * 40) / 1_000_000,
            12,
        );
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });

    it("bills the flux.1.1-pro Replicate leg at Replicate's $0.04 image price", () => {
        const fallback =
            IMAGE_SERVICES["black-forest-labs/flux.1.1-pro:replicate"];
        const parent = IMAGE_SERVICES["black-forest-labs/flux.1.1-pro"];
        const billing = calculateUsageBilling({
            model: "black-forest-labs/flux.1.1-pro",
            usage: { completionImageTokens: 1 },
            servedBy: fallback,
            quotedBy: parent,
        });
        // The leg's own comment: "Replicate's official model: $0.04 per
        // output image". Pre-fix servedPrice: $0.03 — the platform pays
        // Replicate $0.04 per image while charging callers $0.03.
        expect(billing.cost.totalCost).toBeCloseTo(0.04, 12);
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });

    it("bills the flux.2-pro Replicate leg's execution fee at face value too", () => {
        const fallback =
            IMAGE_SERVICES["black-forest-labs/flux.2-pro:replicate"];
        const parent = IMAGE_SERVICES["black-forest-labs/flux.2-pro"];
        const billing = calculateUsageBilling({
            model: "black-forest-labs/flux.2-pro",
            usage: { promptImageTokens: 1, completionImageTokens: 1 },
            servedBy: fallback,
            quotedBy: parent,
        });
        // The leg adds Replicate's $0.015 execution fee on top of the
        // megapixel sheets; both must bill at face value, not 0.75x.
        expect(billing.cost.totalCost).toBeCloseTo(0.015 + 0.015 + 0.015, 12);
        expect(billing.servedPrice).toBeCloseTo(billing.cost.totalCost, 12);
    });
});
