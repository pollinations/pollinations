import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6-sol:openai";
export const parent = "openai/gpt-6-sol";
export const order = 1;

export default {
    provider: "openai",
    priceMultiplier: 1,
    maxCompletionTokens: 128_000,
} satisfies FallbackDefinition;
