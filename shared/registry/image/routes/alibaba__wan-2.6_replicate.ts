import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "alibaba/wan-2.6:replicate";
export const parent = "alibaba/wan-2.6";
export const order = 0;

export default {
    provider: "replicate",
    selectableAspectRatios: ["16:9", "9:16"],
} satisfies FallbackDefinition;
