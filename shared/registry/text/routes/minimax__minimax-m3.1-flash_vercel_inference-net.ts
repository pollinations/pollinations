import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "minimax/minimax-m3.1-flash:vercel:inference-net";
export const parent = "minimax/minimax-m3.1-flash";
export const order = 0;

export default {
    provider: "vercel",
    fallbackOnStatuses: [429],
    contextLength: 1_000_000,
    maxCompletionTokens: 524_288,
    cost: {
        promptTextTokens: perMillion(0.1),
        promptCachedTokens: perMillion(0.005),
        completionTextTokens: perMillion(0.5),
    },
} satisfies FallbackDefinition;
