import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "alibaba/happywan-prime:fal";
export const parent = "alibaba/happywan-prime";
export const order = 0;

export default {
    provider: "fal",
    selectableAspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
} satisfies FallbackDefinition;
