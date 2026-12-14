import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "typesafe/jev-1.14";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: ["jev", "typesafe/jev", "typesafe/jev-1.13"],
    provider: "vercel",
    publisher: "TypeSafe",
    category: "decision",
    addedDate: new Date("2026-09-17").getTime(),
    priceMultiplier: 1, // Billed at cost, no margin.
    paidOnly: true,
    cost: {
        // Vercel TypeSafe route (2026-11-03), with no gateway surcharge.
        promptTextTokens: perMillion(0.042),
        completionTextTokens: perMillion(0),
    },
    title: "Jev",
    description:
        "Get calibrated confidence for choices, scores, and yes/no answers.",
    // Its own request shape, so it is offered on the decisions route and
    // the chat adapter only — /text returns plain content and has nothing
    // to return here.
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    // 64k for state + questions together; 32k for state + the longest
    // question. https://docs.typesafe.ai/models#context-length
    contextLength: 64000,
    isSpecialized: true,
} satisfies ModelDefinition;
