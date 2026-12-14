import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "anthropic/claude-opus-5:aws";
export const parent = "anthropic/claude-opus-5";
export const order = 0;

export default {
    provider: "aws",
    addedDate: new Date("2026-10-24").getTime(),
} satisfies FallbackDefinition;
