import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "anthropic/claude-fable-5.2";

export default {
    supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
    aliases: [],
    provider: "anthropic",
    publisher: "Anthropic",
    category: "text",
    addedDate: new Date("2026-11-09").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // Bedrock global standard rates, verified 2026-11-09.
    // 5-minute cache writes.
    cost: {
        promptTextTokens: perMillion(8),
        promptCachedTokens: perMillion(0.2),
        promptCacheWriteTokens: perMillion(10),
        completionTextTokens: perMillion(40),
    },
    title: "Claude Fable 5.2",
    description:
        "Apply frontier reasoning to demanding projects that require extended planning and tool use.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 20,
    tools: true,
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
