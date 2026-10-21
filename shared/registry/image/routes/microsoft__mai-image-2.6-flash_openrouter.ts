import { perMillion } from "../../price-helpers";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "microsoft/mai-image-2.6-flash:openrouter";
export const parent = "microsoft/mai-image-2.6-flash";
export const order = 0;

export default {
            provider: "openrouter",
            addedDate: new Date("2026-10-24").getTime(),
            // OpenRouter's only endpoint is Azure, at our deployment's rates.
            cost: {
                promptTextTokens: perMillion(1.75) * 1.055,
                promptImageTokens: perMillion(2.5) * 1.055,
                completionImageTokens: perMillion(19) * 1.055,
            },
        } satisfies FallbackDefinition;
