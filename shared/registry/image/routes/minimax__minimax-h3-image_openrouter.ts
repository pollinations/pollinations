import { perMillion } from "../../price-helpers";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "minimax/minimax-h3-image:openrouter";
export const parent = "minimax/minimax-h3-image";
export const order = 0;

export default {
            provider: "openrouter",
            cost: {
                promptTextTokens: perMillion(2.3 * 1.055),
                promptImageTokens: perMillion(1.5 * 1.055),
                completionImageTokens: perMillion(3.8 * 1.055),
            },
        } satisfies FallbackDefinition;
