import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "prunaai/p-video:replicate";
export const parent = "prunaai/p-video";
export const order = 0;

export default { provider: "replicate" } satisfies FallbackDefinition;
