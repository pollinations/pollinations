import { reportedTextCost } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "z-ai/glm-5.2";

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterGlmFlashx,
    aliases: ["glm-5.2", "glm-5p2", "glm"],
    provider: "deepinfra",
    publisher: "Z.ai",
    category: "text",
    addedDate: new Date("2026-01-06").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // DeepInfra FP4 standard tier, 25% discount with no announced end date.
        promptTextTokens: perMillion(0.5625),
        promptCachedTokens: perMillion(0.105),
        completionTextTokens: perMillion(1.8),
    },
    billing: {
        resolveTotalCost: reportedTextCost(1, "deepinfra"),
        // Preserve the public quote from the previous Z.AI route.
        priceFromUsage: {
            promptTextTokens: perMillion(1.477),
            promptCachedTokens: perMillion(0.2743),
            completionTextTokens: perMillion(4.642),
        },
    },
    title: "GLM-5.2",
    description:
        "Analyze long documents and call tools with a model whose weights are publicly available.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
