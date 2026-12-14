import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "alibaba/happywan:fal";
export const parent = "alibaba/happywan";
export const order = 0;

export default {
    provider: "fal",
    selectableAspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
} satisfies FallbackDefinition;
