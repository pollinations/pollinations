import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/scribe-v3";

export default {
    aliases: [],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    addedDate: new Date("2026-11-10").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // https://elevenlabs.io/pricing/api — base transcription, no paid extras.
    cost: { promptAudioSeconds: 0.2 / 3600 },
    title: "Scribe v3",
    description:
        "Transcribe a conversation with speaker labels and a timestamp for each word.",
    inputModalities: ["audio"],
    transcriptionOptions: ["language"],
    outputModalities: ["text"],
    supportedEndpoints: ["/v1/audio/transcriptions"],
} satisfies ModelDefinition;
