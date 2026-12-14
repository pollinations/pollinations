import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "typesafe/jev-1.14:openrouter:typesafe";
export const parent = "typesafe/jev-1.14";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.042) * 1.055,
        completionTextTokens: perMillion(0),
    },
} satisfies FallbackDefinition;
