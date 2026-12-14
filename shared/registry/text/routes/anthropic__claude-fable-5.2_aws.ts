import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "anthropic/claude-fable-5.2:aws";
export const parent = "anthropic/claude-fable-5.2";
export const order = 0;

export default {
    provider: "aws",
    addedDate: new Date("2026-11-09").getTime(),
    // Bedrock global standard rates match direct Anthropic.
} satisfies FallbackDefinition;
