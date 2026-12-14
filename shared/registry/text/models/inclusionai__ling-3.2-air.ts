import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inclusionai/ling-3.2-air";

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterLing32,
    aliases: [],
    provider: "openrouter",
    publisher: "inclusionAI",
    category: "text",
    addedDate: new Date("2026-11-30").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // OpenRouter list rates (2026-11-30) for the Featherless FP8
        // endpoint, including the mandatory 5.5% OpenRouter credit fee.
        promptTextTokens: perMillion(0.5) * 1.055,
        promptCachedTokens: perMillion(0.05) * 1.055,
        completionTextTokens: perMillion(1) * 1.055,
    },
    title: "Ling 3.2 Air",
    description:
        "Efficient reasoning and document understanding over text and images",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
