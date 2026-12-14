import type { ModelDefinition } from "../../registry";
import { ELEVENLABS_VOICES } from "../constants.ts";

export const id = "elevenlabs/eleven-flash-v2.5";

export default {
    aliases: ["tts-flash", "eleven-flash", "flash", "elevenflash"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-05-14").getTime(),
    priceMultiplier: 1,
    cost: {
        // https://elevenlabs.io/pricing/api — Flash/Turbo $0.04 per 1K
        // characters (2026-10-24); a 500-character probe metered 0.24
        // credits/char.
        completionAudioTokens: 0.04 / 1000,
    },
    title: "Eleven Flash v2.5",
    description: "Read text aloud with little delay in any of 32 languages.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: ELEVENLABS_VOICES as string[],
    supportedEndpoints: [
        "/audio/{text}",
        "/v1/audio/speech",
        "/v1/audio/speech/with-timestamps",
    ],
} satisfies ModelDefinition;
