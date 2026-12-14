import { GEMINI_3_SEARCH_BILLING } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "google/gemini-4-neon";

export default {
    supportedParameters: CHAT_PARAMETERS.vertexGemini35,
    aliases: [],
    provider: "google",
    publisher: "Google",
    category: "text",
    addedDate: new Date("2026-11-18").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    // Vertex global pricing announced on 2026-11-18; use list rates.
    cost: {
        promptTextTokens: perMillion(3),
        promptCachedTokens: perMillion(0.15),
        promptCacheWriteTokens: perMillion(3),
        promptAudioTokens: perMillion(3),
        promptImageTokens: perMillion(3),
        promptVideoTokens: perMillion(3),
        completionTextTokens: perMillion(15),
    },
    billing: GEMINI_3_SEARCH_BILLING,
    title: "Gemini 4 Neon",
    description:
        "Multimodal reasoning for coding and tool use, with native web search",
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
