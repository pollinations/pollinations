import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "openai/gpt-6-luna:classic";

export default {
    supportedParameters: CHAT_PARAMETERS.azureResponses,
    aliases: [],
    hidden: true,
    // polli@pollinations.ai, which owns the Classic API's key
    ownerUserId: "LJVtOPiUl0C4uRku8kL8prpp95m8jLnt",
    provider: "azure",
    publisher: "OpenAI",
    category: "text",
    addedDate: new Date("2026-11-26").getTime(),
    paidOnly: false,
    priceMultiplier: 1,
    // Azure Flex tier: half the Standard rates
    cost: {
        promptTextTokens: perMillion(0.05),
        promptCachedTokens: perMillion(0.005),
        promptCacheWriteTokens: perMillion(0.0625),
        completionTextTokens: perMillion(0.25),
    },
    title: "GPT-6 Luna (Classic)",
    description: "Answer free Classic API requests on a capped deployment.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    // Below the 272K long-context price tier
    contextLength: 272000,
    isSpecialized: false,
} satisfies ModelDefinition;
