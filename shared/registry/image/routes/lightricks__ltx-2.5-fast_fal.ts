import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "lightricks/ltx-2.5-fast:fal";
export const parent = "lightricks/ltx-2.5-fast";
export const order = 0;

export default {
            provider: "fal",
            cost: { completionVideoSeconds: 0.09 },
            costVariants: {
                "1080p": { completionVideoSeconds: 0.13 },
                "2k": { completionVideoSeconds: 0.19 },
                "4k": { completionVideoSeconds: 0.3 },
            },
        } satisfies FallbackDefinition;
