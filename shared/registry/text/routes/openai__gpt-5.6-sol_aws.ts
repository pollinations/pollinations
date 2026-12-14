import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-5.6-sol:aws";
export const parent = "openai/gpt-5.6-sol";
export const order = 0;

export default {
    provider: "aws",
    priceMultiplier: 1,
} satisfies FallbackDefinition;
