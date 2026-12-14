import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "google/gemini-decision-1";

export default {
    supportedParameters: CHAT_PARAMETERS.typesafeJev,
    aliases: [],
    provider: "google",
    publisher: "Google",
    category: "decision",
    addedDate: new Date("2026-11-12").getTime(),
    priceMultiplier: 1, // Billed at cost, no margin.
    paidOnly: true,
    cost: {
        // All input modalities share the same rate.
        promptAudioTokens: perMillion(0.1),
        promptImageTokens: perMillion(0.1),
        promptVideoTokens: perMillion(0.1),
        promptTextTokens: perMillion(0.1),
        completionTextTokens: perMillion(0),
    },
    title: "Gemini Decision 1",
    description:
        "Score yes/no, multiple-choice, and ordered-scale questions about text, images, audio, and video in one request.",
    // Same request shape as Jev: decisions route and chat adapter only.
    supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
    inputModalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    tools: false,
    reasoning: false,
    contextLength: 262144,
    maxReferenceImages: 3600,
    maxReferenceVideos: 10,
    isSpecialized: true,
} satisfies ModelDefinition;
