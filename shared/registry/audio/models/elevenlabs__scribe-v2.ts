import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/scribe-v2";

export default {
    aliases: ["scribe_v2", "scribe-v2", "scribe"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    addedDate: new Date("2026-02-13").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // ElevenLabs Scale API plan: Scribe batch $0.20/hour (2026-11-10)
        promptAudioSeconds: 0.2 / 3600,
    },
    title: "Scribe v2",
    description:
        "Transcribe interviews in over 90 languages and label who said what.",
    inputModalities: ["audio"],
    transcriptionOptions: ["language"],
    outputModalities: ["text"],
    supportedEndpoints: ["/v1/audio/transcriptions"],
} satisfies ModelDefinition;
