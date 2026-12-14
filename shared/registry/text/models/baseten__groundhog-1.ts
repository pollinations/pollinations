import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "baseten/groundhog-1";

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
        promptTextTokens: perMillion(0.035),
        completionTextTokens: perMillion(0),
    },
    title: "Groundhog 1",
    description:
        "An efficient 4B-active-parameter decision model that returns calibrated confidence for yes/no, multiple-choice and ordered-score questions over text, JSON and images.",
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 16384,
    isSpecialized: true,
} satisfies ModelDefinition;
