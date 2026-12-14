import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "z-ai/glm-5.3-flash";

export default {
    supportedParameters: CHAT_PARAMETERS.azureGlmFlash,
    aliases: [],
    provider: "azure",
    publisher: "Z.ai",
    category: "text",
    addedDate: new Date("2026-08-27").getTime(),
    paidOnly: false,
    // Azure startup credits pay this route; users pay 75% of list price.
    priceMultiplier: 0.75,
    // Azure Foundry Baseten Global Standard rates, checked 2026-12-09.
    cost: {
        promptTextTokens: perMillion(0.15),
        promptCachedTokens: perMillion(0.03),
        promptImageTokens: perMillion(0.15),
        completionTextTokens: perMillion(0.5),
    },
    title: "GLM-5.3-Flash",
    description:
        "Analyze images alongside long documents at low cost, with room for a million tokens.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 10,
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
