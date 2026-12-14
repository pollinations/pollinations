import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/scribe-v2-realtime";

export default {
    aliases: ["scribe-realtime"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "realtime",
    addedDate: new Date("2026-08-13").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // ElevenLabs Scale API plan: $0.22 per streamed audio hour (2026-11-10).
        promptAudioSeconds: 0.22 / 3600,
    },
    title: "Scribe v2 Realtime",
    description:
        "Display live captions in over 90 languages as the speaker talks.",
    inputModalities: ["audio"],
    outputModalities: ["text"],
    supportedEndpoints: ["/realtime", "/v1/realtime"],
} satisfies ModelDefinition;
