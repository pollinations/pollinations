import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "heygen/heygen-video-1:openrouter";
export const parent = "heygen/heygen-video-1";
export const order = 0;

export default {
            provider: "openrouter",
            addedDate: new Date("2026-10-24").getTime(),
            // OpenRouter HeyGen rates with its 50% launch discount (list
            // $0.02/s at 480p, $0.036/s at 768p), plus the 5.5% credit fee.
            // The handler bills OpenRouter's reported cost.
            cost: { completionVideoSeconds: 0.01 * 1.055 },
            ...defineCostVariants(
                { "768p": { completionVideoSeconds: 0.018 * 1.055 } },
                matchResolution("768p"),
                {
                    "768p": {
                        label: "768p",
                        description:
                            "Applies when the requested video resolution is 768p.",
                    },
                },
                "480p",
            ),
        } satisfies FallbackDefinition;
