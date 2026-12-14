import { reportedTextCost } from "../../gemini-billing";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "z-ai/glm-5.2:openrouter:z-ai-fp8";
export const parent = "z-ai/glm-5.2";
export const order = 0;

export default {
    provider: "openrouter",
    cost: {
        promptTextTokens: perMillion(1.4) * 1.055,
        promptCachedTokens: perMillion(0.26) * 1.055,
        completionTextTokens: perMillion(4.4) * 1.055,
    },
    billing: {
        resolveTotalCost: reportedTextCost(1.055),
        priceFromUsage: true,
    },
} satisfies FallbackDefinition;
