import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "microsoft/microsoft-decision-1.1";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "azure",
    publisher: "Microsoft",
    category: "decision",
    addedDate: new Date("2026-11-17").getTime(),
    priceMultiplier: 0.75,
    paidOnly: false,
    cost: {
        // Azure East US Global Standard retail meter, verified 2026-11-17.
        promptTextTokens: perMillion(0.042),
        completionTextTokens: perMillion(0),
    },
    title: "Microsoft-Decision-1.1",
    description:
        "Route requests quickly by estimating how likely each option is to be the right choice.",
    // Same request shape as Jev: decisions route and chat adapter only.
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 32768,
    isSpecialized: true,
} satisfies ModelDefinition;
