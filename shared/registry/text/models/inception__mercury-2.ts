import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inception/mercury-2";

export default {
    supportedParameters: CHAT_PARAMETERS.mercury,
    aliases: ["mercury-2", "inception", "inception-mercury", "mercury"],
    provider: "inception",
    publisher: "Inception",
    category: "text",
    addedDate: new Date("2026-06-23").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.25),
        promptCachedTokens: perMillion(0.025),
        completionTextTokens: perMillion(0.75),
    },
    title: "Mercury 2",
    description:
        "Get short text replies quickly enough for an interactive app.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    contextLength: 128000,
    isSpecialized: false,
} satisfies ModelDefinition;
