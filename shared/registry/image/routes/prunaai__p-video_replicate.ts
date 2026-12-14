import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "prunaai/p-video:replicate";
export const parent = "prunaai/p-video";
export const order = 0;

export default {
    provider: "replicate",
    selectableAspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
} satisfies FallbackDefinition;
