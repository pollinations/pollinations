import type { FallbackDefinition } from "../../merge-fallbacks";
import { OPENAI_CHAT_AUDIO_VOICES } from "../constants.ts";

export const id = "openai/gpt-audio-1.5:openai";
export const parent = "openai/gpt-audio-1.5";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
    voices: OPENAI_CHAT_AUDIO_VOICES,
} satisfies FallbackDefinition;
