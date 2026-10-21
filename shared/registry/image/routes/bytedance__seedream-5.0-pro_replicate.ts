import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "bytedance/seedream-5.0-pro:replicate";
export const parent = "bytedance/seedream-5.0-pro";
export const order = 0;

export default {
            provider: "replicate",
            cost: { completionImageTokens: 0.09 },
        } satisfies FallbackDefinition;
