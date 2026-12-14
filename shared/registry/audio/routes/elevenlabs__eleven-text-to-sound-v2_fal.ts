import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "elevenlabs/eleven-text-to-sound-v2:fal";
export const parent = "elevenlabs/eleven-text-to-sound-v2";
export const order = 0;

export default {
    provider: "fal",
    cost: { completionAudioSeconds: 0.002 },
    fallbackOnStatuses: [429],
} satisfies FallbackDefinition;
