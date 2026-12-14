import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "deepseek/deepseek-v4.1-flash-1017:fireworks";
export const parent = "deepseek/deepseek-v4.1-flash-1017";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
    provider: "fireworks",
    addedDate: new Date("2026-11-16").getTime(),
    cost: {
        promptTextTokens: perMillion(0.3),
        promptCachedTokens: perMillion(0.006),
        completionTextTokens: perMillion(1.2),
    },
} satisfies FallbackDefinition;
