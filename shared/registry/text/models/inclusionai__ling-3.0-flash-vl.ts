import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inclusionai/ling-3.0-flash-vl";

export default {
    supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
    aliases: [],
    provider: "deepinfra",
    publisher: "inclusionAI",
    category: "text",
    addedDate: new Date("2026-09-19").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // DeepInfra's direct token rates. Image and video input are
        // tokenized into the same provider prompt total.
        promptTextTokens: perMillion(0.06),
        promptCachedTokens: perMillion(0.012),
        promptImageTokens: perMillion(0.06),
        promptVideoTokens: perMillion(0.06),
        completionTextTokens: perMillion(0.18),
    },
    title: "Ling 3.0 Flash VL",
    description:
        "Inspect images or video clips and call tools based on what they show.",
    inputModalities: ["text", "image", "video"],
    outputModalities: ["text"],
    maxReferenceImages: 10,
    maxReferenceVideos: 10,
    tools: true,
    contextLength: 131072,
    isSpecialized: false,
} satisfies ModelDefinition;
