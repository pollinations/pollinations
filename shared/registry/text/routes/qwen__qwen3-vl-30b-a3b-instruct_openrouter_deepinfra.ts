import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "qwen/qwen3-vl-30b-a3b-instruct:openrouter:deepinfra";
export const parent = "qwen/qwen3-vl-30b-a3b-instruct";
export const order = 0;

export default {
    provider: "openrouter",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.15) * 1.055,
        completionTextTokens: perMillion(0.6) * 1.055,
    },
} satisfies FallbackDefinition;
