import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "openai/gpt-5.3-codex:openai";
export const parent = "openai/gpt-5.3-codex";
export const order = 0;

export default {
    // OpenAI retires this route on 2027-04-01.
    provider: "openai",
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(1.75),
        promptCachedTokens: perMillion(0.175),
        completionTextTokens: perMillion(14),
    },
} satisfies FallbackDefinition;
