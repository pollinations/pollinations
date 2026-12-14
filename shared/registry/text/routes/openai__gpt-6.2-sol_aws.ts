import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/gpt-6.2-sol:aws";
export const parent = "openai/gpt-6.2-sol";
export const order = 0;

export default { provider: "aws" } satisfies FallbackDefinition;
