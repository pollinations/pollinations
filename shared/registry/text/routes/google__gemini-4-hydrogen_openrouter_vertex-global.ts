import {
    openRouterGeminiBilling,
    reportedTextCost,
} from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "google/gemini-4-hydrogen:openrouter:vertex-global";
export const parent = "google/gemini-4-hydrogen";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.gemini35,
    provider: "openrouter",
    priceMultiplier: 1,
    addedDate: new Date("2026-11-12").getTime(),
    // OpenRouter Vertex global standard rates, plus OpenRouter's 5.5% credit fee.
    // Keep the direct Vertex quote; bill actual provider receipts if available.
    cost: {
        promptTextTokens: perMillion(1.5) * 1.055,
        promptCachedTokens: perMillion(0.075) * 1.055,
        promptCacheWriteTokens: perMillion(1.5) * 1.055,
        promptAudioTokens: perMillion(1.5) * 1.055,
        promptImageTokens: perMillion(1.5) * 1.055,
        promptVideoTokens: perMillion(1.5) * 1.055,
        completionTextTokens: perMillion(7.5) * 1.055,
    },
    billing: {
        ...openRouterGeminiBilling({
            searchCostPerThousandRequests: 14 * 1.055,
            storageCostPerMillionTokenHours: 1 * 1.055,
        }),
        resolveTotalCost: reportedTextCost(1.055),
    },
} satisfies FallbackDefinition;
