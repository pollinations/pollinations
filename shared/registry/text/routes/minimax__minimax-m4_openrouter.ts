import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "minimax/minimax-m4:openrouter";
export const parent = "minimax/minimax-m4";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.8) * 1.055,
        promptCachedTokens: perMillion(0.05) * 1.055,
        completionTextTokens: perMillion(3.1) * 1.055,
    },
} satisfies FallbackDefinition;
