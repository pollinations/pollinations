import type { ModelDefinition } from "../../registry";

export const id = "microsoft/mai-transcribe-2.5";

export default {
    aliases: [],
    provider: "azure",
    publisher: "Microsoft",
    category: "audio",
    addedDate: new Date("2026-12-07").getTime(),
    paidOnly: false,
    priceMultiplier: 1,
    // Microsoft lists $0.10/hour through the end of 2026.
    // https://microsoft.ai/models/mai-transcribe-2-5/
    cost: { promptAudioSeconds: 0.1 / 3600 },
    title: "MAI Transcribe 2.5",
    description:
        "Transcribe recordings with automatic language detection and segment timestamps.",
    inputModalities: ["audio"],
    outputModalities: ["text"],
    supportedEndpoints: ["/v1/audio/transcriptions"],
} satisfies ModelDefinition;
