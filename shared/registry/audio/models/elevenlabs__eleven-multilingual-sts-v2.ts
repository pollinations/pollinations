import type { ModelDefinition } from "../../registry";
import { ELEVENLABS_VOICES } from "../constants.ts";

export const id = "elevenlabs/eleven-multilingual-sts-v2";

export default {
    aliases: ["voice-changer", "speech-to-speech", "eleven-voice-changer"],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "audio",
    paidOnly: true,
    addedDate: new Date("2026-07-26").getTime(),
    priceMultiplier: 1,
    cost: {
        // ElevenLabs Voice Changer: $0.12 per input minute.
        promptAudioSeconds: 0.12 / 60,
    },
    title: "Voice Changer",
    description:
        "Change the voice in a recording while keeping the speaker's timing and emotion.",
    inputModalities: ["audio"],
    outputModalities: ["audio"],
    voices: ELEVENLABS_VOICES as string[],
    supportedEndpoints: ["/v1/audio/voice-changer"],
} satisfies ModelDefinition;
