import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "tencent/hy3";

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterHy3,
    aliases: [],
    provider: "openrouter",
    publisher: "Tencent",
    category: "text",
    addedDate: new Date("2026-09-13").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Tencent FP8's higher time-of-day rate, plus the 5.5% credit fee.
        promptTextTokens: perMillion(0.132) * 1.055,
        promptCachedTokens: perMillion(0.033) * 1.055,
        completionTextTokens: perMillion(0.528) * 1.055,
    },
    title: "Hy3",
    description: "Carry out a written task step by step using external tools.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
