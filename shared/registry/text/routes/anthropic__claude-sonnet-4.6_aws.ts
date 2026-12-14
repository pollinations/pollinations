import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "anthropic/claude-sonnet-4.6:aws";
export const parent = "anthropic/claude-sonnet-4.6";
export const order = 0;

export default {
    provider: "aws",
    addedDate: new Date("2026-10-24").getTime(),
} satisfies FallbackDefinition;
