import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "recraft/recraft-v4.1-pro-vector:openrouter";
export const parent = "recraft/recraft-v4.1-pro-vector";
export const order = 0;

export default {
            provider: "openrouter",
            addedDate: Date.parse("2026-11-20"),
            // OpenRouter fixed $0.30 per SVG plus 5.5% credit fee.
            cost: { completionImageTokens: 0.3 * 1.055 },
        } satisfies FallbackDefinition;
