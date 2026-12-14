import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "meta/muse-ember:openrouter";
export const parent = "meta/muse-ember";
export const order = 0;

export default {
    provider: "openrouter",
    addedDate: new Date("2026-11-09").getTime(),
    // OpenRouter list rates (2026-11-09) with the 5.5% credit fee applied.
    cost: {
        promptTextTokens: perMillion(0.1) * 1.055,
        promptCachedTokens: perMillion(0.004) * 1.055,
        promptCacheWriteTokens: perMillion(0.125) * 1.055,
        completionTextTokens: perMillion(0.5) * 1.055,
    },
} satisfies FallbackDefinition;
