import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "xiaomi/mimo-v2.6-pro:deepinfra";
export const parent = "xiaomi/mimo-v2.6-pro";
export const order = 0;

export default {
    provider: "deepinfra",
    addedDate: new Date("2026-10-10").getTime(),
    // DeepInfra current discounted rates verified 2026-10-24. Callers keep the Novita quote.
    cost: {
        promptTextTokens: perMillion(0.387),
        promptCachedTokens: perMillion(0.00324),
        completionTextTokens: perMillion(0.783),
    },
} satisfies FallbackDefinition;
