import type { ModelDefinition } from "../../registry";
import { MAI_VOICE_21_VOICES } from "../constants.ts";

export const id = "microsoft/mai-voice-2.1-flash";

export default {
    aliases: [],
    provider: "azure",
    publisher: "Microsoft",
    category: "audio",
    addedDate: new Date("2026-10-08").getTime(),
    paidOnly: false,
    priceMultiplier: 0.75,
    // Direct Azure Speech list rate; Vercel matches it.
    cost: { completionAudioTokens: 15 / 1_000_000 },
    title: "MAI-Voice-2.1 Flash",
    description:
        "Turn written replies into speech with little delay in any of 23 languages.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: [...MAI_VOICE_21_VOICES],
} satisfies ModelDefinition;
