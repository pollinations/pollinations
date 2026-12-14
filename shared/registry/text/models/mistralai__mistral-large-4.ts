import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "mistralai/mistral-large-4";

export default {
    supportedParameters: CHAT_PARAMETERS.mistralLarge4,
    aliases: [],
    provider: "azure",
    publisher: "Mistral",
    category: "text",
    addedDate: new Date("2026-10-06").getTime(),
    paidOnly: false,
    priceMultiplier: 0.75,
    cost: {
        // Azure Foundry Global Standard rates for mistral-large-4-latest,
        // from the Foundry model page (2026-11-11). Matches Mistral's direct
        // standard rate. DataZone deployments cost more.
        promptTextTokens: perMillion(0.7),
        promptCachedTokens: perMillion(0.07),
        completionTextTokens: perMillion(2.1),
    },
    title: "Mistral Large 4",
    description:
        "Combine images, code, and long documents to reason through a task and call tools.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 524288,
    isSpecialized: false,
} satisfies ModelDefinition;
