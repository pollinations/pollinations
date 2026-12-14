import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6-astra:aws";
export const parent = "openai/gpt-6-astra";
export const order = 0;

export default {
    provider: "aws",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
