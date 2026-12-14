import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "meta/muse-spark-open:vercel:baseten";
export const parent = "meta/muse-spark-open";
export const order = 0;

export default {
    // Vercel lists the same parameters as for Muse Wonder (2026-10-23).
    supportedParameters: CHAT_PARAMETERS.vercelMuseWonder,
    provider: "vercel",
    // Vercel AI Gateway BaseTen rates (2026-10-23).
    cost: {
        promptTextTokens: perMillion(1.25),
        promptCachedTokens: perMillion(0.15),
        completionTextTokens: perMillion(4.25),
    },
} satisfies FallbackDefinition;
