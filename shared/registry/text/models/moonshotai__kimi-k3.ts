import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "moonshotai/kimi-k3";

export default {
    supportedParameters: CHAT_PARAMETERS.bedrockKimi,
    aliases: ["kimi-k3"],
    provider: "azure",
    publisher: "Moonshot AI",
    category: "text",
    addedDate: new Date("2026-07-18").getTime(),
    paidOnly: false,
    // Azure startup credits pay this route; users pay 75% of list price.
    priceMultiplier: 0.75,
    // Azure Foundry Baseten Global Standard rates, checked 2026-12-09.
    cost: {
        promptTextTokens: perMillion(3),
        promptCachedTokens: perMillion(0.3),
        // Azure reports image input separately (see kimi-k3.1-pro below);
        // it bills at the input rate.
        promptImageTokens: perMillion(3),
        completionTextTokens: perMillion(15),
    },
    title: "Kimi K3",
    description:
        "Work through programming tasks with images, code, and external tools.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 10,
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
