import { perMillion } from "../../price-helpers";
import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "google/gemini-nano-banana-2.1:vercel";
export const parent = "google/gemini-nano-banana-2.1";
export const order = 0;

export default {
            provider: "vercel",
            // Pinned to Google. Gateway cached-input rate verified 2026-11-11.
            // Record the reported charge and keep the caller's Vertex price.
            cost: {
                promptTextTokens: perMillion(1.5),
                promptImageTokens: perMillion(1.5),
                promptCachedTokens: perMillion(0.15),
                completionTextTokens: perMillion(7.5),
                completionImageTokens: perMillion(30),
            },
        } satisfies FallbackDefinition;
