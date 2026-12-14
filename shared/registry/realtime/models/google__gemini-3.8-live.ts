import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "google/gemini-3.8-live";

export default {
    aliases: [],
    provider: "google",
    publisher: "Google",
    category: "realtime",
    addedDate: new Date("2026-11-20").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(0.75),
        promptAudioTokens: perMillion(3),
        promptImageTokens: perMillion(1),
        promptVideoTokens: perMillion(1),
        completionTextTokens: perMillion(4.5),
        completionAudioTokens: perMillion(12),
    },
    title: "Gemini 3.8 Live",
    description:
        "Talk in real time, share camera frames, and call tools during the conversation.",
    inputModalities: ["text", "audio", "image"],
    outputModalities: ["audio"],
    tools: true,
    contextLength: 131072,
    supportedEndpoints: ["/realtime", "/v1/realtime"],
} satisfies ModelDefinition;
