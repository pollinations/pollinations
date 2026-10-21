import { perMillion } from "../../price-helpers";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "minimax/minimax-h3-image-highspeed:openrouter";
export const parent = "minimax/minimax-h3-image-highspeed";
export const order = 0;

export default {
            provider: "openrouter",
            cost: {
                promptTextTokens: perMillion(2.3 * 1.055),
                promptImageTokens: perMillion(3 * 1.055),
                completionImageTokens: perMillion(7.6 * 1.055),
            },
        } satisfies FallbackDefinition;
