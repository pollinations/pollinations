import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "tencent/hy4-flash:deepinfra";
export const parent = "tencent/hy4-flash";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
    provider: "deepinfra",
    contextLength: 1048576,
    // https://deepinfra.com/tencent/Hy4-flash/api
    cost: {
        promptTextTokens: perMillion(0.07),
        promptCachedTokens: perMillion(0.003),
        completionTextTokens: perMillion(0.281),
    },
} satisfies FallbackDefinition;
