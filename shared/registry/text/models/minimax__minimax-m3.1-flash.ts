import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "minimax/minimax-m3.1-flash";

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
    aliases: [],
    provider: "fireworks",
    publisher: "MiniMax",
    category: "text",
    addedDate: new Date("2026-10-23").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    // Fireworks standard serverless rates (2026-10-23).
    cost: {
        promptTextTokens: perMillion(0.15),
        promptCachedTokens: perMillion(0.015),
        completionTextTokens: perMillion(0.6),
    },
    title: "MiniMax M3.1 Flash",
    description:
        "Combine images, tools, and large amounts of code in a single programming task.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
