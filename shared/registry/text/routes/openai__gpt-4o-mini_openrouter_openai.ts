import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "openai/gpt-4o-mini:openrouter:openai";
export const parent = "openai/gpt-4o-mini";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.15) * 1.055,
        promptCachedTokens: perMillion(0.075) * 1.055,
        completionTextTokens: perMillion(0.6) * 1.055,
    },
} satisfies FallbackDefinition;
