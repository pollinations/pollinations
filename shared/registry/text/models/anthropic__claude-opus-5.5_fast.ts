import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "anthropic/claude-opus-5.5:fast";

export default {
    supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
    aliases: [],
    provider: "vercel",
    publisher: "Anthropic",
    category: "text",
    addedDate: new Date("2026-10-10").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // Research preview: Anthropic's fast mode for Opus 5.5 at 2x standard
    // rates, served by Vercel's anthropic/claude-opus-5.5-fast pinned to
    // Anthropic (2026-10-24). Cache writes use the 5-minute rate.
    cost: {
        promptTextTokens: perMillion(8),
        promptCachedTokens: perMillion(0.4),
        promptCacheWriteTokens: perMillion(10),
        completionTextTokens: perMillion(40),
    },
    title: "Claude Opus 5.5 Fast",
    description:
        "Get faster output for interactive coding and tool use at a premium rate.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 20, // Same image limit as Opus 5.5.
    tools: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
