import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "mistralai/mistral-large-3:aws";
export const parent = "mistralai/mistral-large-3";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.mistralLarge,
    provider: "aws",
    // Bedrock US Standard reports image input in the prompt total.
    cost: {
        promptTextTokens: perMillion(0.5),
        completionTextTokens: perMillion(1.5),
    },
} satisfies FallbackDefinition;
