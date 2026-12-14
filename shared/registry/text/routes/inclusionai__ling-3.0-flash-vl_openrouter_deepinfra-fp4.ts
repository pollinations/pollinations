import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inclusionai/ling-3.0-flash-vl:openrouter:deepinfra-fp4";
export const parent = "inclusionai/ling-3.0-flash-vl";
export const order = 0;

export default {
    provider: "openrouter",
    supportedParameters: CHAT_PARAMETERS.openRouterLing,
    // Covers a direct API outage. Both routes use DeepInfra.
    cost: {
        promptTextTokens: perMillion(0.06) * 1.055,
        promptCachedTokens: perMillion(0.012) * 1.055,
        promptImageTokens: perMillion(0.06) * 1.055,
        promptVideoTokens: perMillion(0.06) * 1.055,
        completionTextTokens: perMillion(0.18) * 1.055,
    },
} satisfies FallbackDefinition;
