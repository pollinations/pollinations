import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "minimax/minimax-m2.7";

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterMinimax27,
    aliases: ["minimax-m2p7", "minimax-m2.5", "minimax-m2p5", "minimax-m2.7"],
    provider: "openrouter",
    publisher: "MiniMax",
    category: "text",
    addedDate: new Date("2026-01-06").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // OpenRouter Groq rates, including the 5.5% credit fee.
        promptTextTokens: perMillion(0.6) * 1.055,
        completionTextTokens: perMillion(1.8) * 1.055,
    },
    title: "MiniMax M2.7",
    description:
        "Debug and refactor code across programming languages, with low-cost tool use for multistep tasks.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 196608,
    isSpecialized: false,
} satisfies ModelDefinition;
