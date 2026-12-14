import type { ModelDefinition } from "../../registry";

export const id = "elevenlabs/eleven-text-to-sound-v2";

export default {
    aliases: ["sfx", "sound-effects", "eleven-sound-effects", "eleven-sfx"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-06-22").getTime(),
    priceMultiplier: 1,
    cost: {
        // ElevenLabs Sound Effects: $0.12/minute, billed from the
        // character-cost meter (12 credits per second; 60 credits when
        // no duration is set).
        completionAudioSeconds: 0.002,
    },
    title: "Eleven Text to Sound v2",
    description:
        "Turn a short description, such as footsteps on gravel, into a sound effect.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
} satisfies ModelDefinition;
