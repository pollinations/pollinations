import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "stability-ai/stable-diffusion-3.5-large:stability";
export const parent = "stability-ai/stable-diffusion-3.5-large";
export const order = 0;

export default {
            provider: "stability",
            cost: { completionImageTokens: 0.065 },
        } satisfies FallbackDefinition;
