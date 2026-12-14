import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "baseten/bison-1:openrouter:baseten";
export const parent = "baseten/bison-1";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.1) * 1.055,
        completionTextTokens: perMillion(0),
    },
} satisfies FallbackDefinition;
