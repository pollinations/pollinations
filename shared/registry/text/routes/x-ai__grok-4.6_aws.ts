import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "x-ai/grok-4.6:aws";
export const parent = "x-ai/grok-4.6";
export const order = 0;

export default {
    provider: "aws",
    priceMultiplier: 1,
    addedDate: new Date("2026-09-24").getTime(),
    // AWS global Standard rates (2026-10-30), with no context surcharge.
    cost: {
        promptTextTokens: perMillion(2),
        promptCachedTokens: perMillion(0.5),
        promptImageTokens: perMillion(2),
        completionTextTokens: perMillion(6),
    },
} satisfies FallbackDefinition;
