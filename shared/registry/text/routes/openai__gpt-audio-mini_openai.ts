import type { FallbackDefinition } from "../../merge-fallbacks";
import { OPENAI_CHAT_AUDIO_VOICES } from "../constants.ts";

export const id = "openai/gpt-audio-mini:openai";
export const parent = "openai/gpt-audio-mini";
export const order = 0;

export default {
    provider: "openai",
    priceMultiplier: 1,
    voices: OPENAI_CHAT_AUDIO_VOICES,
} satisfies FallbackDefinition;
