import {
    openRouterGeminiBilling,
    reportedTextCost,
} from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "google/gemini-4-carbon:openrouter:ai-studio";
export const parent = "google/gemini-4-carbon";
export const order = 0;

export default {
    provider: "openrouter",
    addedDate: new Date("2026-11-11").getTime(),
    // OpenRouter's posted AI Studio launch rates. Receipt totals also
    // cover rate changes and the tokens used by the Exa tool loop.
    cost: {
        promptTextTokens: perMillion(2) * 1.055,
        promptCachedTokens: perMillion(0.1) * 1.055,
        promptCacheWriteTokens: perMillion(2) * 1.055,
        promptAudioTokens: perMillion(2) * 1.055,
        promptImageTokens: perMillion(2) * 1.055,
        promptVideoTokens: perMillion(2) * 1.055,
        completionTextTokens: perMillion(10) * 1.055,
    },
    billing: {
        ...openRouterGeminiBilling({
            searchCostPerThousandRequests: 7 * 1.055,
            storageCostPerMillionTokenHours: 2.25 * 1.055,
        }),
        resolveTotalCost: reportedTextCost(1.055),
    },
} satisfies FallbackDefinition;
