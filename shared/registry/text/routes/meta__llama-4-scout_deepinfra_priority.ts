import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "meta/llama-4-scout:deepinfra:priority";
export const parent = "meta/llama-4-scout";
export const order = 0;

export default {
    provider: "deepinfra",
    priceMultiplier: 1,
    addedDate: new Date("2026-10-24").getTime(),
    // Priority recovers standard-pool overloads. Callers retain the primary quote.
    cost: {
        promptTextTokens: perMillion(0.15),
        promptImageTokens: perMillion(0.15),
        completionTextTokens: perMillion(0.45),
    },
} satisfies FallbackDefinition;
