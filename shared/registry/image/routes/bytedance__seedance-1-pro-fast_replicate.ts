import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "bytedance/seedance-1-pro-fast:replicate";
export const parent = "bytedance/seedance-1-pro-fast";
export const order = 0;

export default {
            provider: "replicate",
            addedDate: new Date("2026-10-24").getTime(),
            // Replicate per-second rates by resolution (2026-10-24).
            cost: { completionVideoSeconds: 0.025 },
            ...defineCostVariants(
                {
                    "480p": { completionVideoSeconds: 0.015 },
                    "1080p": { completionVideoSeconds: 0.06 },
                },
                matchResolution("480p", "1080p"),
                {
                    "480p": {
                        label: "480p",
                        description:
                            "Applies when the requested video resolution is 480p.",
                    },
                    "1080p": {
                        label: "1080p",
                        description:
                            "Applies when the requested video resolution is 1080p.",
                    },
                },
                "720p",
            ),
        } satisfies FallbackDefinition;
