import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "liquid/d1.2";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: ["d1.2", "liquid/d1"],
    provider: "vercel",
    publisher: "Liquid AI",
    category: "decision",
    addedDate: new Date("2026-11-17").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        promptTextTokens: perMillion(0.02),
        promptCachedTokens: perMillion(0.02),
        completionTextTokens: perMillion(0),
    },
    title: "d1.2",
    description:
        "Get choices, scores, or probabilities for questions about text or JSON data.",
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 65536,
    isSpecialized: true,
} satisfies ModelDefinition;
