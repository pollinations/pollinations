import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "amazon/ergo-1.0";

export default {
    supportedParameters: CHAT_PARAMETERS.bedrockErgo,
    aliases: [],
    provider: "aws",
    publisher: "Amazon",
    category: "text",
    addedDate: new Date("2026-12-01").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // AWS Bedrock global cross-region Standard rates (Amazon Ergo-1.0
        // model card, 2026-12-01). Billed directly by AWS, so no OpenRouter fee.
        promptTextTokens: perMillion(1),
        promptCachedTokens: perMillion(0.03),
        promptCacheWriteTokens: perMillion(1.25),
        completionTextTokens: perMillion(3),
    },
    title: "Ergo",
    description:
        "Agentic software development and tool use with summarized reasoning.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
