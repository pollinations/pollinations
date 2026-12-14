import { openRouterGeminiBilling } from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "google/gemini-4-argon:openrouter:ai-studio";
export const parent = "google/gemini-4-argon";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.gemini35AiStudio,
    provider: "openrouter",
    priceMultiplier: 1,
    addedDate: new Date("2026-10-13").getTime(),
    // OpenRouter AI Studio promotional rates verified 2026-10-24,
    // including the 5.5% credit fee. Callers keep the Vertex quote.
    cost: {
        promptTextTokens: perMillion(2) * 1.055,
        promptCachedTokens: perMillion(0.1) * 1.055,
        promptCacheWriteTokens: perMillion(2) * 1.055,
        promptAudioTokens: perMillion(2) * 1.055,
        promptImageTokens: perMillion(2) * 1.055,
        promptVideoTokens: perMillion(2) * 1.055,
        completionTextTokens: perMillion(10) * 1.055,
    },
    // Reported explicit cache writes include five minutes of storage.
    billing: openRouterGeminiBilling({
        searchCostPerThousandRequests: 14 * 1.055,
        storageCostPerMillionTokenHours: 2.25 * 1.055,
    }),
} satisfies FallbackDefinition;
