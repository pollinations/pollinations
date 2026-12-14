import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "subquadratic/subq-snap-1.2";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "vercel",
    publisher: "Subquadratic",
    category: "decision",
    addedDate: new Date("2026-12-02").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        // Vercel AI Gateway list rate (2026-12-02). Decisions generate no output tokens.
        promptTextTokens: perMillion(0.04),
        completionTextTokens: perMillion(0),
    },
    title: "SubQ Snap 1.2",
    description:
        "Classify, route, or score text and images with calibrated yes/no, choice, and scale answers.",
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 393216,
    isSpecialized: true,
} satisfies ModelDefinition;
