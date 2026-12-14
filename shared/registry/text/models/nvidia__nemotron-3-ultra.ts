import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "nvidia/nemotron-3-ultra";

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
    aliases: [
        "nemotron-3-ultra",
        "nvidia-nemotron-3-ultra",
        "nemotron-3-ultra-550b-a55b",
        "nemotron",
    ],
    provider: "azure",
    publisher: "NVIDIA",
    category: "text",
    addedDate: new Date("2026-07-27").getTime(),
    paidOnly: false,
    priceMultiplier: 0.75,
    cost: {
        // Azure Fireworks Models, Data Zone Standard (Azure retail prices,
        // 2026-11-09): $0.66/$0.13/$2.64 per million. Fireworks drops its
        // own serverless endpoint on 2026-11-07.
        promptTextTokens: perMillion(0.66),
        promptCachedTokens: perMillion(0.13),
        completionTextTokens: perMillion(2.64),
    },
    title: "Nemotron 3 Ultra",
    description:
        "Investigate research questions and programming problems across several rounds of tool use.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
