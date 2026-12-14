import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen4-max";

export default {
    supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
    aliases: [],
    provider: "alibaba",
    publisher: "Qwen",
    category: "text",
    addedDate: new Date("2026-11-16").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Alibaba Model Studio pay-as-you-go list rates, 0-1M tier (CNY 10 in,
        // CNY 0.5 cached, CNY 12.5 5-minute write, CNY 30 out per 1M tokens),
        // converted at the rate Vercel's listing implies (6.67 CNY per USD).
        promptImageTokens: perMillion(1.5),
        promptTextTokens: perMillion(1.5),
        promptCachedTokens: perMillion(0.075),
        promptCacheWriteTokens: perMillion(1.875),
        completionTextTokens: perMillion(4.5),
    },
    title: "Qwen 4 Max",
    description:
        "Work across large codebases and use screenshots to reason about programming tasks.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
