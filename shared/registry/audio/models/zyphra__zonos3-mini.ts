import type { ModelDefinition } from "../../registry";

export const id = "zyphra/zonos3-mini";

export default {
    aliases: [],
    provider: "vast",
    publisher: "Zyphra",
    category: "audio",
    addedDate: new Date("2026-11-17").getTime(),
    paidOnly: true,
    priceMultiplier: 31.25,
    // Loaded cost measured on a Vast RTX 3060.
    cost: { completionAudioTokens: 0.16 / 1_000_000 },
    priceUnits: { completionAudioTokens: { unit: "byte" } },
    title: "ZONOS3-Mini",
    description:
        "Read text aloud in the Alloy voice or clone a voice from a reference recording.",
    inputModalities: ["text", "audio"],
    maxReferenceAudios: 1, // One reference_audio URL.
    outputModalities: ["audio"],
    voices: ["alloy"],
    supportedEndpoints: ["/v1/audio/speech"],
} satisfies ModelDefinition;
