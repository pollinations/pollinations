import { defineCostVariants, longContextAbove } from "../../cost-variants";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "openai/gpt-6.3-astra";

export default {
    supportedParameters: CHAT_PARAMETERS.azureResponses,
    aliases: [],
    provider: "openai",
    publisher: "OpenAI",
    category: "text",
    addedDate: new Date("2026-12-11").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(8),
        promptCachedTokens: perMillion(0.4),
        promptCacheWriteTokens: perMillion(10),
        completionTextTokens: perMillion(40),
    },
    ...defineCostVariants(
        {
            long_context: {
                promptTextTokens: perMillion(16),
                promptCachedTokens: perMillion(0.8),
                promptCacheWriteTokens: perMillion(20),
                completionTextTokens: perMillion(60),
            },
        },
        longContextAbove(272_000),
        {
            long_context: {
                label: "Long context (>272K)",
                description:
                    "More than 272,000 prompt tokens; the higher rates apply to the full request.",
            },
        },
        "≤272K context",
        [
            {
                "key": "context",
                "label": "Context",
                "unit": "tokens",
                "values": {
                    "": "≤272K",
                    "long_context": ">272K",
                },
            },
        ],
    ),
    title: "GPT-6.3 Astra",
    description:
        "Solve long-running reasoning tasks with image inputs and tool calls.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 10,
    tools: true,
    reasoning: true,
    contextLength: 1050000,
    isSpecialized: false,
} satisfies ModelDefinition;
