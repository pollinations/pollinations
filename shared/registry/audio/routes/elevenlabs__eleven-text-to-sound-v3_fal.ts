import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "elevenlabs/eleven-text-to-sound-v3:fal";
export const parent = "elevenlabs/eleven-text-to-sound-v3";
export const order = 0;

export default {
    provider: "fal",
    cost: { completionAudioSeconds: 0.002 },
} satisfies FallbackDefinition;
