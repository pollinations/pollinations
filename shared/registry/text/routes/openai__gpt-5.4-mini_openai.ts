import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-5.4-mini:openai";
export const parent = "openai/gpt-5.4-mini";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
