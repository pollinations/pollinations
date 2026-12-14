import { GEMINI_3_SEARCH_BILLING } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "google/gemini-4-hydrogen";

export default {
    supportedParameters: CHAT_PARAMETERS.vertexGemini35,
    aliases: [],
    provider: "google",
    publisher: "Google",
    category: "text",
    addedDate: new Date("2026-11-12").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        promptTextTokens: perMillion(1.5),
        promptCachedTokens: perMillion(0.075),
        promptCacheWriteTokens: perMillion(1.5),
        promptAudioTokens: perMillion(1.5),
        promptImageTokens: perMillion(1.5),
        promptVideoTokens: perMillion(1.5),
        completionTextTokens: perMillion(7.5),
    },
    billing: GEMINI_3_SEARCH_BILLING,
    title: "Gemini 4 Hydrogen",
    description:
        "High-throughput agentic model for long-horizon coding, tool use and multimodal analysis with a 1M-token context",
    inputModalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    maxReferenceImages: 3000,
    maxReferenceVideos: 10,
    tools: true,
    search: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
