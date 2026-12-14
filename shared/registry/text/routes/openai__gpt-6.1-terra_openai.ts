import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6.1-terra:openai";
export const parent = "openai/gpt-6.1-terra";
export const order = 1;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
