import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen3-coder-30b-a3b-instruct";

export default {
    supportedParameters: CHAT_PARAMETERS.bedrockQwenCoder,
    aliases: ["qwen3-coder", "qwen3-coder-30b-a3b-instruct", "qwen-coder"],
    provider: "openrouter",
    publisher: "Qwen",
    category: "text",
    addedDate: new Date("2025-10-07").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // SiliconFlow FP8 through OpenRouter, including its 5.5% fee.
        promptTextTokens: perMillion(0.07) * 1.055,
        // The receipt reports cache hits at the full input rate.
        promptCachedTokens: perMillion(0.07) * 1.055,
        completionTextTokens: perMillion(0.28) * 1.055,
    },
    title: "Qwen3 Coder 30B",
    description:
        "Turn a written description into code or get a quick fix for an existing snippet.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
