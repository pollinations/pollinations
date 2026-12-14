import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "openai/gpt-oss-20b:openrouter:parasail";
export const parent = "openai/gpt-oss-20b";
export const order = 0;

export default {
    provider: "openrouter",
    addedDate: new Date("2026-12-06").getTime(),
    cost: {
        promptTextTokens: perMillion(0.03) * 1.055,
        completionTextTokens: perMillion(0.15) * 1.055,
    },
} satisfies FallbackDefinition;
