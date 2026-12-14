import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-realtime-2.1-mini:openai";
export const parent = "openai/gpt-realtime-2.1-mini";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
