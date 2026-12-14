import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "moonshotai/kimi-k2.7-code:openrouter:coreweave-int4";
export const parent = "moonshotai/kimi-k2.7-code";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterKimiCoreWeave,
    provider: "openrouter",
    addedDate: new Date("2026-12-04").getTime(),
    cost: {
        // OpenRouter CoreWeave int4 rates, including the 5.5% credit fee.
        promptTextTokens: perMillion(0.6) * 1.055,
        promptCachedTokens: perMillion(0.12) * 1.055,
        promptCacheWriteTokens: perMillion(0.6) * 1.055,
        promptImageTokens: perMillion(0.6) * 1.055,
        completionTextTokens: perMillion(3) * 1.055,
    },
} satisfies FallbackDefinition;
