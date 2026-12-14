import { defineCostVariants, longContextAbove } from "../../cost-variants";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen3.7-plus:alibaba";
export const parent = "qwen/qwen3.7-plus";
export const order = 0;

export default {
    provider: "alibaba",
    supportedParameters: CHAT_PARAMETERS.alibabaQwen,
    addedDate: new Date("2026-10-24").getTime(),
    // Direct Alibaba (International), limited-time 20% off list.
    // Explicit-cache reads cost 10% of input; recorded at the implicit 20%.
    cost: {
        promptTextTokens: perMillion(0.32),
        promptCachedTokens: perMillion(0.064),
        promptCacheWriteTokens: perMillion(0.4),
        promptImageTokens: perMillion(0.32),
        completionTextTokens: perMillion(1.28),
    },
    ...defineCostVariants(
        {
            long_context: {
                promptTextTokens: perMillion(0.96),
                promptCachedTokens: perMillion(0.192),
                promptCacheWriteTokens: perMillion(1.2),
                promptImageTokens: perMillion(0.96),
                completionTextTokens: perMillion(3.84),
            },
        },
        longContextAbove(256_000),
        {
            long_context: {
                label: "Long context (>256K)",
                description:
                    "More than 256,000 prompt tokens; the higher rates apply to the whole request.",
            },
        },
        "≤256K context",
        [
            {
                key: "context",
                label: "Context",
                unit: "tokens",
                values: { "": "≤256K", long_context: ">256K" },
            },
        ],
    ),
} satisfies FallbackDefinition;
