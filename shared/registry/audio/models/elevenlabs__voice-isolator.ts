import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/voice-isolator";

export default {
    aliases: ["voice-isolator", "audio-cleanup", "eleven-voice-isolator"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-07-26").getTime(),
    priceMultiplier: 1,
    cost: {
        // ElevenLabs Voice Isolator: $0.12 per input minute.
        promptAudioSeconds: 0.12 / 60,
    },
    title: "Voice Isolator",
    description:
        "Remove background noise from audio or video so the speaker is easier to hear.",
    inputModalities: ["audio", "video"],
    audioInputConstraints: { min_seconds: 4.6 },
    outputModalities: ["audio"],
    supportedEndpoints: ["/v1/audio/voice-isolator"],
} satisfies ModelDefinition;
