import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "nvidia/nemotron-3.5-lightning:deepinfra";
export const parent = "nvidia/nemotron-3.5-lightning";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.deepinfraNemotron,
    provider: "deepinfra",
    addedDate: new Date("2026-11-09").getTime(),
    cost: {
        // DeepInfra BF16 rates (2026-10-24): $0.06/$0.03/$0.16 per million.
        promptTextTokens: perMillion(0.06),
        promptCachedTokens: perMillion(0.03),
        completionTextTokens: perMillion(0.16),
    },
} satisfies FallbackDefinition;
