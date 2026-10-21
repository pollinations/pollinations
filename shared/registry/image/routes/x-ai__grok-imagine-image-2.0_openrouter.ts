import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "x-ai/grok-imagine-image-2.0:openrouter";
export const parent = "x-ai/grok-imagine-image-2.0";
export const order = 0;

export default {
            provider: "openrouter",
            addedDate: new Date("2026-10-24").getTime(),
            cost: {
                promptImageTokens: 0.01 * 1.055,
                completionImageTokens: 0.06 * 1.055, // medium, 1K
            },
            costVariants: {
                low_1k: {
                    promptImageTokens: 0.01 * 1.055,
                    completionImageTokens: 0.04 * 1.055,
                },
                low_2k: {
                    promptImageTokens: 0.01 * 1.055,
                    completionImageTokens: 0.06 * 1.055,
                },
                medium_2k: {
                    promptImageTokens: 0.01 * 1.055,
                    completionImageTokens: 0.08 * 1.055,
                },
            },
        } satisfies FallbackDefinition;
