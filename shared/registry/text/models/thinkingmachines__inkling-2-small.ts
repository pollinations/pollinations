import { reportedTextCost } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "thinkingmachines/inkling-2-small";

export default {
    supportedParameters: CHAT_PARAMETERS.inkling2,
    aliases: [],
    provider: "openrouter",
    publisher: "Thinking Machines",
    category: "text",
    addedDate: new Date("2026-12-07").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // OpenRouter PrimeIntellect FP4 standard rates plus 5.5% credit fee.
    // Use the upstream cost receipt for the actual serving route.
    cost: {
        promptTextTokens: perMillion(0.15) * 1.055,
        promptCachedTokens: perMillion(0.03) * 1.055,
        completionTextTokens: perMillion(0.5) * 1.055,
    },
    billing: { resolveTotalCost: reportedTextCost(1.055) },
    title: "Inkling 2 Small",
    description:
        "A 594B-parameter multimodal mixture-of-experts model with 17B active parameters. Handles coding, tool calling, structured output and image-grounded reasoning with controllable effort across a one-million-token context.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
