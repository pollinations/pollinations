import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "anthropic/claude-opus-5.5:fast:openrouter:anthropic-fast";
export const parent = "anthropic/claude-opus-5.5:fast";
export const order = 0;

export default {
    provider: "openrouter",
    addedDate: new Date("2026-10-24").getTime(),
    // OpenRouter's anthropic/fast endpoint, plus the 5.5% credit fee.
    cost: {
        promptTextTokens: perMillion(8) * 1.055,
        promptCachedTokens: perMillion(0.4) * 1.055,
        promptCacheWriteTokens: perMillion(10) * 1.055,
        completionTextTokens: perMillion(40) * 1.055,
    },
} satisfies FallbackDefinition;
