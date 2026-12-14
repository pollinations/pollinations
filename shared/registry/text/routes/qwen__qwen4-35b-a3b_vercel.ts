import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "qwen/qwen4-35b-a3b:vercel";
export const parent = "qwen/qwen4-35b-a3b";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.vercelQwen4Max,
    provider: "vercel",
    addedDate: new Date("2026-12-04").getTime(),
    cost: {
        promptTextTokens: perMillion(0.06),
        promptCachedTokens: perMillion(0.003),
        promptCacheWriteTokens: perMillion(0.075),
        completionTextTokens: perMillion(0.36),
    },
} satisfies FallbackDefinition;
