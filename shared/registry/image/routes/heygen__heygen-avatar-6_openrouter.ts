import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "heygen/heygen-avatar-6:openrouter";
export const parent = "heygen/heygen-avatar-6";
export const order = 0;

export default {
    provider: "openrouter",
    cost: { completionVideoSeconds: 0.1 * 1.055 },
    costVariants: { "2k": { completionVideoSeconds: 0.145 * 1.055 } },
    selectableAspectRatios: [],
} satisfies FallbackDefinition;
