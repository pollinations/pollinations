import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "nvidia/nemotron-3.5-lightning";

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
    aliases: ["nemotron-3.5-lightning"],
    provider: "azure",
    publisher: "NVIDIA",
    category: "text",
    addedDate: new Date("2026-08-19").getTime(),
    paidOnly: false,
    priceMultiplier: 0.75,
    perUserRpm: 60,
    cost: {
        // Azure Fireworks Models, Data Zone Standard (Azure retail prices,
        // 2026-11-09): $0.06/$0.01/$0.22 per million. Fireworks drops its
        // own serverless endpoint on 2026-11-07.
        promptTextTokens: perMillion(0.06),
        promptCachedTokens: perMillion(0.01),
        completionTextTokens: perMillion(0.22),
    },
    title: "Nemotron 3.5 Lightning",
    description:
        "Process a high volume of text requests quickly with tool calls and structured results.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
