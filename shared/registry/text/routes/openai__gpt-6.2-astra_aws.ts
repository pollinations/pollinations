import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6.2-astra:aws";
export const parent = "openai/gpt-6.2-astra";
export const order = 0;

export default { provider: "aws" } satisfies FallbackDefinition;
