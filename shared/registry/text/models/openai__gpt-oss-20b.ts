import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "openai/gpt-oss-20b";

export default {
    supportedParameters: CHAT_PARAMETERS.deepinfraGptOss,
    aliases: ["gpt-oss-20b", "ovh-reasoning", "gpt-oss"],
    provider: "deepinfra",
    publisher: "OpenAI",
    category: "text",
    addedDate: new Date("2026-07-18").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        promptTextTokens: perMillion(0.03),
        promptCachedTokens: perMillion(0.015),
        completionTextTokens: perMillion(0.14),
    },
    title: "GPT-OSS 20B",
    description:
        "Work through written logic problems with a compact model whose weights are publicly available.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 131072,
    isSpecialized: false,
} satisfies ModelDefinition;
