import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen4-35b-a3b";

export default {
    supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
    aliases: [],
    provider: "alibaba",
    publisher: "Qwen",
    category: "text",
    addedDate: new Date("2026-12-04").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Alibaba Model Studio international (Singapore) list rates (2026-12-04),
        // USD per 1M tokens. Alibaba lists one input rate, so image input uses it too.
        promptTextTokens: perMillion(0.06),
        promptImageTokens: perMillion(0.06),
        promptCachedTokens: perMillion(0.003),
        promptCacheWriteTokens: perMillion(0.075),
        completionTextTokens: perMillion(0.36),
    },
    title: "Qwen 4 35B A3B",
    description:
        "Long-context coding and reasoning over text and images, with tool calling.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
