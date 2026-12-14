import type { ModelDefinition } from "../../registry";

export const id = "sonilo/sonilo-1.1-sfx";

export default {
    aliases: [],
    provider: "fal",
    publisher: "Sonilo",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-10-15").getTime(),
    priceMultiplier: 1,
    cost: {
        // fal's price per second of video. Charges use fal's reported
        // seconds at its live endpoint price.
        completionAudioSeconds: 0.009,
    },
    title: "Sonilo 1.1 SFX",
    description:
        "Generate a separate sound effects track that follows the action and matches the length of the input video.",
    inputModalities: ["text", "video"],
    outputModalities: ["audio"],
} satisfies ModelDefinition;
