import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "cloudflare/clef-2";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "openrouter",
    publisher: "Cloudflare",
    category: "decision",
    addedDate: new Date("2026-12-11").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        // OpenRouter input rate including its 5.5% credit-purchase fee.
        promptTextTokens: perMillion(0.24) * 1.055,
        promptCachedTokens: perMillion(0.24) * 1.055,
        promptImageTokens: perMillion(0.24) * 1.055,
        completionTextTokens: perMillion(0),
    },
    title: "Clef 2",
    description:
        "Score typed questions against text, structured JSON, or images and return probabilities for each option.",
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 65536,
    isSpecialized: true,
} satisfies ModelDefinition;
