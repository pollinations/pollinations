import type { ModelDefinition } from "../../registry";
import { ELEVENLABS_VOICES } from "../constants.ts";

export const id = "elevenlabs/eleven-v3";

export default {
    aliases: ["text-to-speech", "eleven", "elevenlabs"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    addedDate: new Date("2026-02-07").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        // https://elevenlabs.io/pricing/api — $0.08 per 1K characters
        // (2026-10-24); a 500-character probe metered 0.482 credits/char.
        completionAudioTokens: 0.08 / 1000,
    },
    title: "Eleven v3",
    description: "Read a script aloud with cues for pauses and emotion.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: ELEVENLABS_VOICES as string[],
    supportedEndpoints: [
        "/audio/{text}",
        "/v1/audio/speech",
        "/v1/audio/speech/with-timestamps",
    ],
} satisfies ModelDefinition;
