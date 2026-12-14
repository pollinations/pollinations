import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen4-max:vercel";
export const parent = "qwen/qwen4-max";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.vercelQwen4Max,
    provider: "vercel",
    addedDate: new Date("2026-11-16").getTime(),
    cost: {
        promptTextTokens: perMillion(1.5),
        promptCachedTokens: perMillion(0.075),
        promptCacheWriteTokens: perMillion(1.875),
        completionTextTokens: perMillion(4.5),
    },
} satisfies FallbackDefinition;
