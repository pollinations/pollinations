import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6.1-terra:aws";
export const parent = "openai/gpt-6.1-terra";
export const order = 0;

export default {
    provider: "aws",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
