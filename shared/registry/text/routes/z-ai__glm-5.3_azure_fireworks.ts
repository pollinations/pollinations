import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";

export const id = "z-ai/glm-5.3:azure:fireworks";
export const parent = "z-ai/glm-5.3";
export const order = 0;

export default {
    provider: "azure",
    addedDate: new Date("2026-12-09").getTime(),
    cost: {
        promptTextTokens: perMillion(1.75),
        promptCachedTokens: perMillion(0.325),
        completionTextTokens: perMillion(5.5),
    },
} satisfies FallbackDefinition;
