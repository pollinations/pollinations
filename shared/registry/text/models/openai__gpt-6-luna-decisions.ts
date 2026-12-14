import { defineCostVariants, longContextAbove } from "../../cost-variants";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "openai/gpt-6-luna-decisions";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "azure",
    publisher: "OpenAI",
    category: "decision",
    addedDate: new Date("2026-10-07").getTime(),
    priceMultiplier: 0.75,
    paidOnly: true,
    cost: {
        // Foundry Decisions: $0.10/M input through 272K tokens.
        // Output is free; cache reads and writes are subsets of input.
        promptTextTokens: perMillion(0.1),
        promptCachedTokens: perMillion(0.01),
        promptCacheWriteTokens: perMillion(0.125),
        completionTextTokens: perMillion(0),
    },
    ...defineCostVariants(
        {
            long_context: {
                promptTextTokens: perMillion(0.2),
                promptCachedTokens: perMillion(0.02),
                promptCacheWriteTokens: perMillion(0.25),
                completionTextTokens: perMillion(0),
            },
        },
        longContextAbove(272_000),
        {
            long_context: {
                label: "Long context (>272K)",
                description:
                    "More than 272,000 input tokens; the input rate doubles for the full request.",
            },
        },
        "≤272K context",
        [
            {
                key: "context",
                label: "Context",
                unit: "tokens",
                values: { "": "≤272K", long_context: ">272K" },
            },
        ],
    ),
    title: "GPT-6 Luna Decisions",
    description:
        "Get probabilities and confidence scores for decisions about text.",
    // Same request shape as Jev: decisions route and chat adapter only.
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 1050000,
    isSpecialized: true,
} satisfies ModelDefinition;
