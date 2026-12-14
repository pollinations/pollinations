import { defineCostVariants, longContextAtLeast } from "../../cost-variants";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "x-ai/grok-4.7";

export default {
    supportedParameters: CHAT_PARAMETERS.grok47,
    aliases: [],
    provider: "azure",
    publisher: "xAI",
    category: "text",
    addedDate: new Date("2026-09-21").getTime(),
    paidOnly: false,
    // Azure startup credits pay this route; users pay 75% of list price.
    priceMultiplier: 0.75,
    // Azure Foundry Global Standard rates, checked 2026-12-09.
    cost: {
        promptTextTokens: perMillion(2),
        promptCachedTokens: perMillion(0.5),
        promptImageTokens: perMillion(2),
        completionTextTokens: perMillion(6),
    },
    ...defineCostVariants(
        {
            long_context: {
                promptTextTokens: perMillion(4),
                promptCachedTokens: perMillion(1),
                promptImageTokens: perMillion(4),
                completionTextTokens: perMillion(12),
            },
        },
        longContextAtLeast(200_000),
        {
            long_context: {
                label: "Long context (200K+)",
                description:
                    "At least 200,000 prompt tokens; all token prices double for the full request.",
            },
        },
        "<200K context",
        [
            {
                "key": "context",
                "label": "Context",
                "unit": "tokens",
                "values": {
                    "": "<200K",
                    "long_context": "≥200K",
                },
            },
        ],
    ),
    title: "Grok 4.7",
    description:
        "Carry out long coding or research tasks that need repeated tool calls.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 10,
    tools: true,
    reasoning: true,
    contextLength: 500000,
    isSpecialized: false,
} satisfies ModelDefinition;
