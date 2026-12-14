import { defineCostVariants, longContextAtLeast } from "../../cost-variants";
import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "x-ai/grok-4.7:azure:datazone";
export const parent = "x-ai/grok-4.7";
export const order = 0;

export default {
    provider: "azure",
    addedDate: new Date("2026-12-09").getTime(),
    cost: {
        promptTextTokens: perMillion(2.2),
        promptCachedTokens: perMillion(0.55),
        promptImageTokens: perMillion(2.2),
        completionTextTokens: perMillion(6.6),
    },
    ...defineCostVariants(
        {
            long_context: {
                promptTextTokens: perMillion(4.4),
                promptCachedTokens: perMillion(1.1),
                promptImageTokens: perMillion(4.4),
                completionTextTokens: perMillion(13.2),
            },
        },
        longContextAtLeast(200_000),
        {
            long_context: {
                label: "Long context (≥200K)",
                description:
                    "Azure doubles text, cached, and output rates for the whole request.",
            },
        },
        "<200K context",
    ),
} satisfies FallbackDefinition;
