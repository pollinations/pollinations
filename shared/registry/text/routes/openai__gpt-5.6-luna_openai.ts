import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-5.6-luna:openai";
export const parent = "openai/gpt-5.6-luna";
export const order = 1;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
