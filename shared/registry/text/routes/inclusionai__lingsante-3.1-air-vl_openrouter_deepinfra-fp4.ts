import { reportedTextCost } from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inclusionai/lingsante-3.1-air-vl:openrouter:deepinfra-fp4";
export const parent = "inclusionai/lingsante-3.1-air-vl";
export const order = 0;

export default {
    provider: "openrouter",
    supportedParameters: CHAT_PARAMETERS.openRouterLing32,
    cost: {
        promptTextTokens: perMillion(0.12) * 1.055,
        promptCachedTokens: perMillion(0.024) * 1.055,
        promptImageTokens: perMillion(0.12) * 1.055,
        completionTextTokens: perMillion(0.36) * 1.055,
    },
    billing: { resolveTotalCost: reportedTextCost(1.055) },
} satisfies FallbackDefinition;
