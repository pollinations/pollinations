import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/eleven-text-to-sound-v3";

export default {
    aliases: [],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-11-10").getTime(),
    priceMultiplier: 1,
    // Workspace analytics: $0.002/submitted second; auto-duration costs $0.01.
    cost: { completionAudioSeconds: 0.002 },
    title: "Eleven Text to Sound v3",
    description:
        "Describe a sound effect or vocal sound and turn it into a clip or repeating loop.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
} satisfies ModelDefinition;
