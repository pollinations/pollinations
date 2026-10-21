import { perMillion } from "../../price-helpers";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "bytedance/seedance-2.5-flash:openrouter";
export const parent = "bytedance/seedance-2.5-flash";
export const order = 0;

export default {
            provider: "openrouter",
            cost: { completionVideoTokens: perMillion(7 * 1.055) },
            costVariants: {
                "720p": { completionVideoTokens: perMillion(7 * 1.055) },
                video_in_480p: {
                    completionVideoTokens: perMillion(4.3 * 1.055),
                },
                video_in_720p: {
                    completionVideoTokens: perMillion(4.3 * 1.055),
                },
            },
        } satisfies FallbackDefinition;
