import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "stability-ai/stable-image-core:stability";
export const parent = "stability-ai/stable-image-core";
export const order = 0;

export default {
            provider: "stability",
            cost: { completionImageTokens: 0.03 },
        } satisfies FallbackDefinition;
