import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "baseten/bison-1";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "vercel",
    publisher: "Baseten",
    category: "decision",
    addedDate: new Date("2026-11-20").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        promptTextTokens: perMillion(0.1),
        completionTextTokens: perMillion(0),
    },
    title: "Bison 1",
    maxReferenceImages: 16,
    description:
        "A 31B-parameter decision model that scores predefined choices and classifications with calibrated probabilities from text, JSON or image context.",
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 32768,
    isSpecialized: true,
} satisfies ModelDefinition;
