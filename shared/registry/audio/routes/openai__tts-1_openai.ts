import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "openai/tts-1:openai";
export const parent = "openai/tts-1";
export const order = 0;

export default { provider: "openai" } satisfies FallbackDefinition;
