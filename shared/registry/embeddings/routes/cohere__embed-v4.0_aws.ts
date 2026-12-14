import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "cohere/embed-v4.0:aws";
export const parent = "cohere/embed-v4.0";
export const order = 0;

export default {
    provider: "aws",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.12),
        promptImageTokens: perMillion(0.12),
    },
} satisfies FallbackDefinition;
