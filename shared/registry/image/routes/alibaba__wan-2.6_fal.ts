import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "alibaba/wan-2.6:fal";
export const parent = "alibaba/wan-2.6";
export const order = 1;

export default {
    provider: "fal",
    addedDate: new Date("2026-09-01").getTime(),
    selectableAspectRatios: ["16:9", "9:16"],
} satisfies FallbackDefinition;
