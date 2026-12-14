import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "respan/span-01-lite";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "openrouter",
    publisher: "Respan",
    category: "decision",
    addedDate: new Date("2026-09-30").getTime(),
    priceMultiplier: 1, // Free upstream, so billed at zero.
    // Free upstream, so Quest balance can reach it at no cost.
    paidOnly: false,
    cost: {
        promptTextTokens: perMillion(0),
        completionTextTokens: perMillion(0),
    },
    title: "Span-01 Lite",
    description:
        "Estimate whether a conversation shows the behavior described in a plain-text yes/no question. Respan retains prompts and excludes them from training.",
    // Same request shape as Jev: decisions route and chat adapter only.
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    isSpecialized: true,
} satisfies ModelDefinition;
