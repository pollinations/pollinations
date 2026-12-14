import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "google/gemini-decision-1:openrouter:ai-studio";
export const parent = "google/gemini-decision-1";
export const order = 0;

export default {
    provider: "openrouter",
    cost: {
        promptAudioTokens: perMillion(0.1) * 1.055,
        promptImageTokens: perMillion(0.1) * 1.055,
        promptVideoTokens: perMillion(0.1) * 1.055,
        promptTextTokens: perMillion(0.1) * 1.055,
        completionTextTokens: perMillion(0),
    },
} satisfies FallbackDefinition;
