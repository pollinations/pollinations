import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "openai/text-embedding-3-small:openai";
export const parent = "openai/text-embedding-3-small";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
    cost: { promptTextTokens: perMillion(0.02) },
} satisfies FallbackDefinition;
