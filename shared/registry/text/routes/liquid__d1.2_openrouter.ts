import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "liquid/d1.2:openrouter";
export const parent = "liquid/d1.2";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.02) * 1.055,
        promptCachedTokens: perMillion(0.02) * 1.055,
        completionTextTokens: perMillion(0),
    },
} satisfies FallbackDefinition;
