import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "perplexity/pplx-decider-v1.2:perplexity";
export const parent = "perplexity/pplx-decider-v1.2";
export const order = 0;

export default {
    provider: "perplexity",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
