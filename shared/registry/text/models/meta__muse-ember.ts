import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "meta/muse-ember";

export default {
    supportedParameters: CHAT_PARAMETERS.museSpark,
    aliases: [],
    provider: "vercel",
    publisher: "Meta",
    category: "text",
    addedDate: new Date("2026-11-09").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // The Vercel quote has no separate charge for fallback cache writes.
    cost: {
        promptTextTokens: perMillion(0.1),
        promptCachedTokens: perMillion(0.004),
        promptCacheWriteTokens: 0,
        completionTextTokens: perMillion(0.5),
    },
    title: "Muse Ember",
    description:
        "Multimodal agent model with a 1M-token context, implicit prompt caching and tool use",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
