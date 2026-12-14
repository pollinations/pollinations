import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6-luna-decisions:openai";
export const parent = "openai/gpt-6-luna-decisions";
export const order = 0;

export default { provider: "openai" } satisfies FallbackDefinition;
