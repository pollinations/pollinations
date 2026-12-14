import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "liquid/d1.3-ultra:openrouter";
export const parent = "liquid/d1.3-ultra";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    // OpenRouter lists $0.042/M input; include its 5.5% funding fee.
    // Fallback is a separate gateway to the same Liquid backend.
    cost: {
        promptTextTokens: perMillion(0.042) * 1.055,
        promptCachedTokens: perMillion(0.042) * 1.055,
        completionTextTokens: perMillion(0),
    },
} satisfies FallbackDefinition;
