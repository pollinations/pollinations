import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "black-forest-labs/flux-3-1-image:fal";
export const parent = "black-forest-labs/flux-3-1-image";
export const order = 0;

export default {
            provider: "fal",
            // fal receipts set provider cost. Customers keep the OpenRouter quote.
            cost: { completionImageTokens: 0.015 },
            costVariants: {
                "2k": { completionImageTokens: 0.04 },
                "4k": { completionImageTokens: 0.11 },
            },
        } satisfies FallbackDefinition;
