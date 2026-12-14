import { reportedTextCost } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "z-ai/glm-5.4";

export default {
    supportedParameters: CHAT_PARAMETERS.vercelGlm54,
    aliases: [],
    provider: "vercel",
    publisher: "Z.ai",
    category: "text",
    addedDate: new Date("2026-12-02").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // Public rates. The Baseten receipt records its lower cache-read cost.
    cost: {
        promptTextTokens: perMillion(1.4),
        promptCachedTokens: perMillion(0.26),
        completionTextTokens: perMillion(4.4),
    },
    billing: {
        resolveTotalCost: reportedTextCost(1, "vercel"),
        priceFromUsage: true,
    },
    title: "GLM-5.4",
    description:
        "Multimodal reasoning model for coding, visual understanding and agent workflows.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    maxCompletionTokens: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
