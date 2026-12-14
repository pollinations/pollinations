import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "nvidia/nemotron-3-ultra:deepinfra";
export const parent = "nvidia/nemotron-3-ultra";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.deepinfraNemotron,
    provider: "deepinfra",
    addedDate: new Date("2026-11-09").getTime(),
    // DeepInfra NVFP4 standard-tier rates (2026-10-24).
    cost: {
        promptTextTokens: perMillion(0.5),
        promptCachedTokens: perMillion(0.1),
        completionTextTokens: perMillion(2.2),
    },
} satisfies FallbackDefinition;
