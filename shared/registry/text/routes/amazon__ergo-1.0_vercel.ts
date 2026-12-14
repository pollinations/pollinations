import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "amazon/ergo-1.0:vercel";
export const parent = "amazon/ergo-1.0";
export const order = 0;

export default {
    provider: "vercel",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(1),
        promptCachedTokens: perMillion(0.03),
        promptCacheWriteTokens: perMillion(1.25),
        completionTextTokens: perMillion(3),
    },
} satisfies FallbackDefinition;
