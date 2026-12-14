import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "openai/gpt-4o-mini";

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterGpt4oMini,
    aliases: [],
    provider: "openai",
    publisher: "OpenAI",
    category: "text",
    addedDate: new Date("2026-09-12").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // OpenAI Standard rates (2026-10-24). Image inputs are included
        // in promptTextTokens by the provider.
        promptTextTokens: perMillion(0.15),
        promptCachedTokens: perMillion(0.075),
        completionTextTokens: perMillion(0.6),
    },
    title: "GPT-4o Mini",
    description:
        "Summarize a message, describe a photo, or ask follow-up questions about either.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 10, // OpenAI vision limit: 10 images/chat request (provider cap).
    tools: true,
    contextLength: 128000,
    isSpecialized: false,
} satisfies ModelDefinition;
