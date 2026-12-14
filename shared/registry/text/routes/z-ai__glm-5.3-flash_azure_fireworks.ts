import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "z-ai/glm-5.3-flash:azure:fireworks";
export const parent = "z-ai/glm-5.3-flash";
export const order = 0;

export default {
    provider: "azure",
    addedDate: new Date("2026-12-09").getTime(),
    cost: {
        promptTextTokens: perMillion(0.188),
        promptCachedTokens: perMillion(0.038),
        promptImageTokens: perMillion(0.188),
        completionTextTokens: perMillion(0.625),
    },
} satisfies FallbackDefinition;
