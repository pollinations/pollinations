import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "moonshotai/kimi-k2.7-code";

export default {
    supportedParameters: CHAT_PARAMETERS.openRouterKimiMoonshot,
    aliases: ["kimi-k2.7-code", "kimi-k2.7", "kimi-k2p7", "kimi-code"],
    provider: "openrouter",
    publisher: "Moonshot AI",
    category: "text",
    addedDate: new Date("2026-06-12").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // OpenRouter Inceptron int4 rates (2026-12-03), including the
        // account's 5.5% credit-purchase fee. Same int4 checkpoint as
        // Moonshot's own endpoint; no separate cache-write rate.
        promptTextTokens: perMillion(0.63) * 1.055,
        promptCachedTokens: perMillion(0.15) * 1.055,
        promptCacheWriteTokens: perMillion(0.63) * 1.055,
        promptImageTokens: perMillion(0.63) * 1.055,
        completionTextTokens: perMillion(3.5) * 1.055,
    },
    title: "Kimi K2.7 Code",
    description:
        "Plan a code change, reason through it, and edit the code step by step.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 30,
    tools: true,
    reasoning: true,
    contextLength: 262144,
    isSpecialized: false,
} satisfies ModelDefinition;
