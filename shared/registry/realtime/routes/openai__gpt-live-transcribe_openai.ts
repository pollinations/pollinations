import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-live-transcribe:openai";
export const parent = "openai/gpt-live-transcribe";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
