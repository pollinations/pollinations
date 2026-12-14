import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen3.8-2.4t-a95b";

export default {
    supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
    aliases: ["qwen3.8-2.4t-a95b"],
    provider: "alibaba",
    publisher: "Qwen",
    category: "text",
    addedDate: new Date("2026-08-14").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Alibaba Model Studio Singapore rates.
        promptTextTokens: perMillion(2),
        promptCachedTokens: perMillion(0.25),
        completionTextTokens: perMillion(6),
    },
    cacheVersion: "2026-11-12-a95b-checkpoint",
    title: "Qwen3.8 2.4T A95B",
    description:
        "Use open-weight reasoning for extended coding tasks with tools. For image input, use Qwen3.8 Max.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
