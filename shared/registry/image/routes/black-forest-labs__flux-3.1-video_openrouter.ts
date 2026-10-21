import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "black-forest-labs/flux-3.1-video:openrouter";
export const parent = "black-forest-labs/flux-3.1-video";
export const order = 0;

export default {
            provider: "openrouter",
            cost: { completionVideoSeconds: 0.06 * 1.055 },
            costVariants: {
                "1080p": { completionVideoSeconds: 0.11 * 1.055 },
                reference: { completionVideoSeconds: 0.065 * 1.055 },
                "1080p_reference": { completionVideoSeconds: 0.115 * 1.055 },
            },
        } satisfies FallbackDefinition;
