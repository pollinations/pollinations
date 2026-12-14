import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/tts-1-hd:openai";
export const parent = "openai/tts-1-hd";
export const order = 0;

export default {
    provider: "openai",
    cost: { completionAudioTokens: 30 / 1_000_000 },
} satisfies FallbackDefinition;
