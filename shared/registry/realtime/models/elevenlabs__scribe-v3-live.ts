import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/scribe-v3-live";

export default {
    aliases: [],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "realtime",
    addedDate: new Date("2026-11-10").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // https://elevenlabs.io/pricing/api — base transcription, no paid extras.
    cost: { promptAudioSeconds: 0.22 / 3600 },
    title: "Scribe v3 Live",
    description:
        "Caption multilingual speech as it happens, with interim text that updates as the speaker continues.",
    inputModalities: ["audio"],
    outputModalities: ["text"],
    supportedEndpoints: ["/realtime", "/v1/realtime"],
} satisfies ModelDefinition;
