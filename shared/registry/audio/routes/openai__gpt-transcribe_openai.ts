import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-transcribe:openai";
export const parent = "openai/gpt-transcribe";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
