import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "recraft/recraft-v4.1-flash:openrouter";
export const parent = "recraft/recraft-v4.1-flash";
export const order = 0;

export default {
            provider: "openrouter",
            addedDate: new Date("2026-10-24").getTime(),
            // $0.007 per image plus the 5.5% OpenRouter credit fee.
            cost: { completionImageTokens: 0.007 * 1.055 },
        } satisfies FallbackDefinition;
