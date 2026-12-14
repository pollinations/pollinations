import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "alibaba/wan-3.0:fal";
export const parent = "alibaba/wan-3.0";
export const order = 0;

export default {
    provider: "fal",
    // fal lists Alibaba's per-second rates and also bills input video
    // seconds, so the route inherits the Alibaba cost sheet.
    selectableAspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
} satisfies FallbackDefinition;
