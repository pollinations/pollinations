import { GEMINI_3_SEARCH_BILLING } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "google/gemini-4-carbon";

export default {
    supportedParameters: CHAT_PARAMETERS.vertexGemini35,
    aliases: [],
    provider: "google",
    publisher: "Google",
    category: "text",
    addedDate: new Date("2026-11-11").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    // Vertex global list rates (2026-11-11). The 50% credit-back promotion
    // through 2026-11-30 is not priced in, matching Gemini 4 Argon.
    cost: {
        promptTextTokens: perMillion(4),
        promptCachedTokens: perMillion(0.2),
        promptCacheWriteTokens: perMillion(4), // No Vertex cache-write rate listed; input rate assumed.
        promptAudioTokens: perMillion(4),
        promptImageTokens: perMillion(4),
        promptVideoTokens: perMillion(4),
        completionTextTokens: perMillion(20),
    },
    billing: GEMINI_3_SEARCH_BILLING,
    title: "Gemini 4 Carbon",
    description:
        "Plan changes across a large coding project with room for many files in one request.",
    inputModalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    maxReferenceImages: 3000, // Vertex Carbon shares this limit with documents.
    maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
    tools: true,
    search: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
