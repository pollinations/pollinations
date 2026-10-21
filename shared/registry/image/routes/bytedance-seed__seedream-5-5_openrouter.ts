import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "bytedance-seed/seedream-5-5:openrouter";
export const parent = "bytedance-seed/seedream-5-5";
export const order = 0;

export default {
            provider: "openrouter",
            cost: {
                promptImageTokens: 0.008 * 1.055,
                completionImageTokens: 0.02 * 1.055,
            },
            costVariants: {
                "2k": {
                    promptImageTokens: 0.008 * 1.055,
                    completionImageTokens: 0.035 * 1.055,
                },
            },
        } satisfies FallbackDefinition;
