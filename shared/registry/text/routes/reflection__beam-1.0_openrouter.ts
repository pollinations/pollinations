import { reportedTextCost } from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "reflection/beam-1.0:openrouter";
export const parent = "reflection/beam-1.0";
export const order = 0;

export default {
    provider: "openrouter",
    supportedParameters: CHAT_PARAMETERS.openRouterBeam,
    cost: {
        promptTextTokens: perMillion(0.3) * 1.055,
        promptCachedTokens: perMillion(0.05) * 1.055,
        completionTextTokens: perMillion(1) * 1.055,
    },
    billing: { resolveTotalCost: reportedTextCost(1.055) },
} satisfies FallbackDefinition;
