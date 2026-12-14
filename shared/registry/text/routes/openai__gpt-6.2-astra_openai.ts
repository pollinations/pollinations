import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6.2-astra:openai";
export const parent = "openai/gpt-6.2-astra";
export const order = 1;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
