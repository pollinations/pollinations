import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "z-ai/glm-5.3";

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
    aliases: ["glm-5.3"],
    provider: "azure",
    publisher: "Z.ai",
    category: "text",
    addedDate: new Date("2026-08-19").getTime(),
    paidOnly: false,
    // Azure startup credits pay this route; users pay 75% of list price.
    priceMultiplier: 0.75,
    // Azure Foundry Baseten Global Standard rates, checked 2026-12-09.
    cost: {
        promptTextTokens: perMillion(1.4),
        promptCachedTokens: perMillion(0.14),
        completionTextTokens: perMillion(4.4),
    },
    title: "GLM-5.3",
    description:
        "Work through extended software engineering tasks with a model that reasons before every answer.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
