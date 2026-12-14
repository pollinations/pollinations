import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6.2-sol:openai";
export const parent = "openai/gpt-6.2-sol";
export const order = 1;

export default {
    provider: "openai",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
