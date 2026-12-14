import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "liquid/d1.3-ultra";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "vercel",
    publisher: "Liquid AI",
    category: "decision",
    addedDate: new Date("2026-12-01").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        promptTextTokens: perMillion(0.042),
        promptCachedTokens: perMillion(0.042),
        completionTextTokens: perMillion(0),
    },
    title: "Liquid d1.3 Ultra",
    description:
        "Score typed yes/no, multiple-choice, and scale questions against text or image context, returning calibrated probabilities without output-token generation.",
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 65536,
    isSpecialized: true,
} satisfies ModelDefinition;
