import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "stepfun/step-5:openrouter";
export const parent = "stepfun/step-5";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(1) * 1.055,
        promptCachedTokens: perMillion(0.1) * 1.055,
        completionTextTokens: perMillion(2.7) * 1.055,
    },
} satisfies FallbackDefinition;
