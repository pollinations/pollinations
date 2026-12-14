import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "subquadratic/subq-savant-1.4";

export default {
    supportedParameters: CHAT_PARAMETERS.vercelReasoningSampled,
    aliases: [],
    provider: "vercel",
    publisher: "Subquadratic",
    category: "text",
    addedDate: new Date("2026-12-02").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Vercel AI Gateway list rates (2026-12-02), with no added fee.
        promptTextTokens: perMillion(0.1),
        promptCachedTokens: perMillion(0.01),
        completionTextTokens: perMillion(0.5),
    },
    title: "SubQ Savant 1.4",
    description:
        "Long-context reasoning over documents, code, and images, with tool calling.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 4194304,
    isSpecialized: false,
} satisfies ModelDefinition;
