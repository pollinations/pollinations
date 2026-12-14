import { reportedTextCost } from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "z-ai/glm-5.4:openrouter:primeintellect";
export const parent = "z-ai/glm-5.4";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterGlm54,
    provider: "openrouter",
    maxCompletionTokens: 131072,
    cost: {
        promptTextTokens: perMillion(1.2) * 1.055,
        promptCachedTokens: perMillion(0.22) * 1.055,
        completionTextTokens: perMillion(4) * 1.055,
    },
    billing: { resolveTotalCost: reportedTextCost(1.055) },
} satisfies FallbackDefinition;
