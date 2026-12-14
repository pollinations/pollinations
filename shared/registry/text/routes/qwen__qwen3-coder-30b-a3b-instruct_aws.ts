import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "qwen/qwen3-coder-30b-a3b-instruct:aws";
export const parent = "qwen/qwen3-coder-30b-a3b-instruct";
export const order = 0;

export default {
    provider: "aws",
    cost: {
        promptTextTokens: perMillion(0.15),
        completionTextTokens: perMillion(0.6),
    },
} satisfies FallbackDefinition;
