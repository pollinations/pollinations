import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "baseten/groundhog-1:openrouter:baseten";
export const parent = "baseten/groundhog-1";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.035) * 1.055,
        completionTextTokens: perMillion(0),
    },
} satisfies FallbackDefinition;
