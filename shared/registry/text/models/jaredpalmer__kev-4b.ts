import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "jaredpalmer/kev-4b";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "openrouter",
    publisher: "Jared Palmer",
    category: "decision",
    addedDate: new Date("2026-09-30").getTime(),
    priceMultiplier: 1, // Billed at cost, no margin.
    paidOnly: true,
    cost: {
        // OpenRouter list price plus its 5.5% credit fee, as every
        // OpenRouter route records.
        promptTextTokens: perMillion(0.042) * 1.055,
        completionTextTokens: perMillion(0),
    },
    title: "Kev 4B",
    description:
        "Get choices, scores, or probabilities from a small open-weight model with zero prompt retention.",
    // Same request shape as Jev: decisions route and chat adapter only.
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 8192,
    isSpecialized: true,
} satisfies ModelDefinition;
