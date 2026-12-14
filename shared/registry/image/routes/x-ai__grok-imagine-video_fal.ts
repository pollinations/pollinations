import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "x-ai/grok-imagine-video:fal";
export const parent = "x-ai/grok-imagine-video";
export const order = 0;

export default {
    provider: "fal",
    cost: {
        promptImageTokens: 0.002,
        completionVideoSeconds: 0.07,
    },
    selectableAspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
} satisfies FallbackDefinition;
