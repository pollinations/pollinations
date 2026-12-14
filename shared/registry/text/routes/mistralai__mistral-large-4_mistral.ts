import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "mistralai/mistral-large-4:mistral";
export const parent = "mistralai/mistral-large-4";
export const order = 0;

export default {
    provider: "mistral",
    addedDate: new Date("2026-11-12").getTime(),
    // Mistral direct API standard rates.
    cost: {
        promptTextTokens: perMillion(0.7),
        promptCachedTokens: perMillion(0.07),
        completionTextTokens: perMillion(2.1),
    },
} satisfies FallbackDefinition;
