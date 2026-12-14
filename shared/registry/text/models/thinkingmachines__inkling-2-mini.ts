import { reportedTextCost } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "thinkingmachines/inkling-2-mini";

export default {
    supportedParameters: CHAT_PARAMETERS.inkling2,
    aliases: [],
    provider: "openrouter",
    publisher: "Thinking Machines",
    category: "text",
    addedDate: new Date("2026-11-20").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // OpenRouter PrimeIntellect FP4 standard rates plus 5.5% credit fee.
    // Use the upstream cost receipt for the actual serving route.
    cost: {
        promptTextTokens: perMillion(0.075) * 1.055,
        promptCachedTokens: perMillion(0.015) * 1.055,
        completionTextTokens: perMillion(0.3) * 1.055,
    },
    billing: { resolveTotalCost: reportedTextCost(1.055) },
    title: "Inkling 2 Mini",
    description:
        "A compact 26.4B-parameter multimodal mixture-of-experts model with 3.4B active parameters and repeated transformer layers. Supports code generation, tool calling, RAG and image-grounded dialogue across a one-million-token context.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
