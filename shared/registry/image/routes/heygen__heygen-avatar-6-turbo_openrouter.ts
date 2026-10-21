import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "heygen/heygen-avatar-6-turbo:openrouter";
export const parent = "heygen/heygen-avatar-6-turbo";
export const order = 0;

export default {
            provider: "openrouter",
            addedDate: new Date("2026-11-20").getTime(),
            cost: { completionVideoSeconds: 0.05 * 1.055 },
            ...defineCostVariants(
                { "2k": { completionVideoSeconds: 0.0875 * 1.055 } },
                matchResolution("2k"),
                {
                    "2k": {
                        label: "2K",
                        description: "Applies at 2K resolution.",
                    },
                },
                "1080p",
            ),
        } satisfies FallbackDefinition;
