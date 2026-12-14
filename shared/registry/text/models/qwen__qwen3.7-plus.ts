import { defineCostVariants, longContextAtLeast } from "../../cost-variants";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen3.7-plus";

export default {
    supportedParameters: CHAT_PARAMETERS.qwen37,
    aliases: [
        "qwen3.7",
        "qwen3.7-plus",
        "qwen3p7-plus",
        "qwen3.6",
        "qwen3.6-plus",
        "qwen3p6-plus",
        "qwen-large",
    ],
    provider: "openrouter",
    publisher: "Qwen",
    category: "text",
    addedDate: new Date("2026-06-12").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // OpenRouter's Alibaba endpoint, verified 2026-12-08. It raises all
    // token rates at 256K prompt tokens. It folds image tokens into
    // prompt tokens; the direct Alibaba fallback reports them separately
    // at the same rate.
    cost: {
        promptTextTokens: perMillion(0.2208) * 1.055,
        promptCachedTokens: perMillion(0.0448) * 1.055,
        promptCacheWriteTokens: perMillion(0.2752) * 1.055,
        promptImageTokens: perMillion(0.2208) * 1.055,
        completionTextTokens: perMillion(0.8808) * 1.055,
    },
    ...defineCostVariants(
        {
            long_context: {
                promptTextTokens: perMillion(0.6608) * 1.055,
                promptCachedTokens: perMillion(0.1328) * 1.055,
                promptCacheWriteTokens: perMillion(0.8256) * 1.055,
                promptImageTokens: perMillion(0.6608) * 1.055,
                completionTextTokens: perMillion(2.6408) * 1.055,
            },
        },
        longContextAtLeast(256_000),
        {
            long_context: {
                label: "Long context (256K+)",
                description:
                    "At least 256,000 prompt tokens; the higher rates apply to the whole request.",
            },
        },
        "<256K context",
        [
            {
                "key": "context",
                "label": "Context",
                "unit": "tokens",
                "values": {
                    "": "<256K",
                    "long_context": "≥256K",
                },
            },
        ],
    ),
    title: "Qwen3.7 Plus",
    description:
        "Write code or use tools for everyday tasks involving text and images.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 10,
    tools: true,
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
