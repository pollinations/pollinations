import type { FallbackDefinition } from "../../merge-fallbacks";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "openai/gpt-5.4:openai";
export const parent = "openai/gpt-5.4";
export const order = 1;

export default {
    provider: "openai",
    priceMultiplier: 1,
    maxCompletionTokens: 128_000,
    supportedParameters: CHAT_PARAMETERS.azureResponses,
    supportsLogprobs: false,
    supportsChatVerbosity: false,
    supportsExplicitPromptCache: false,
} satisfies FallbackDefinition;
