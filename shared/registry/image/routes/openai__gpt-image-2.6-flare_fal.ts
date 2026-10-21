import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-image-2.6-flare:fal";
export const parent = "openai/gpt-image-2.6-flare";
export const order = 0;

export default { provider: "fal", cost: {} } satisfies FallbackDefinition;
