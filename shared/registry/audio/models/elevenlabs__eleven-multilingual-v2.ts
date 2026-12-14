import type { ModelDefinition } from "../../registry";
import { ELEVENLABS_VOICES } from "../constants.ts";

export const id = "elevenlabs/eleven-multilingual-v2";

export default {
    aliases: [
        "multilingual-v2",
        "eleven-v2",
        "tts-multilingual",
        "eleven-multilingual-v2",
    ],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-06-22").getTime(),
    priceMultiplier: 1,
    cost: {
        // https://elevenlabs.io/pricing/api — $0.08 per 1K characters
        // (2026-10-24).
        completionAudioTokens: 0.08 / 1000,
    },
    title: "Eleven Multilingual v2",
    description:
        "Narrate text in 29 languages, with timestamps for highlighting the words as you listen.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: ELEVENLABS_VOICES as string[],
    supportedEndpoints: [
        "/audio/{text}",
        "/v1/audio/speech",
        "/v1/audio/speech/with-timestamps",
    ],
} satisfies ModelDefinition;
