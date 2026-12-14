import type { ModelDefinition } from "../../registry";
import { ELEVENLABS_VOICES } from "../constants.ts";

export const id = "elevenlabs/eleven-v3:dialogue";

export default {
    aliases: ["eleven-dialogue", "dialogue", "text-to-dialogue"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-07-26").getTime(),
    priceMultiplier: 1,
    cost: {
        // ElevenLabs Text to Dialogue uses the v3 TTS character rate:
        // $0.08 per 1K characters (2026-10-24).
        completionAudioTokens: 0.08 / 1000,
    },
    title: "Text to Dialogue",
    description:
        "Turn a script into a conversation with a different voice for each speaker.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: ELEVENLABS_VOICES as string[],
} satisfies ModelDefinition;
