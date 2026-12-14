import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inception/mercury-3";

export default {
    supportedParameters: CHAT_PARAMETERS.mercury3,
    aliases: [],
    provider: "inception",
    publisher: "Inception",
    category: "text",
    addedDate: new Date("2026-10-19").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // Inception's 50% launch rate. Recheck when the promotion ends.
    cost: {
        promptTextTokens: perMillion(0.1),
        promptCachedTokens: perMillion(0.01),
        completionTextTokens: perMillion(0.35),
    },
    title: "Mercury 3",
    description:
        "Generate fast text replies for a search assistant or a voice app.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
