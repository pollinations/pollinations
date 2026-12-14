import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "google/gemini-3.5-transcribe-live";

export default {
    aliases: [],
    provider: "google",
    publisher: "Google",
    category: "realtime",
    addedDate: new Date("2026-11-20").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        promptAudioTokens: perMillion(3.5),
        completionTextTokens: perMillion(21),
    },
    title: "Gemini 3.5 Transcribe Live",
    description:
        "Stream speech to receive interim captions and a verbatim transcript for each committed utterance.",
    inputModalities: ["audio"],
    outputModalities: ["text"],
    supportedEndpoints: ["/realtime", "/v1/realtime"],
} satisfies ModelDefinition;
