import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inclusionai/lingsante-3.1-air-vl";

export default {
    supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
    aliases: [],
    provider: "deepinfra",
    publisher: "inclusionAI",
    category: "text",
    addedDate: new Date("2026-12-05").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // DeepInfra direct token rates (2026-12-10); image input uses the
        // same provider prompt total as text.
        promptTextTokens: perMillion(0.12),
        promptCachedTokens: perMillion(0.024),
        promptImageTokens: perMillion(0.12),
        completionTextTokens: perMillion(0.36),
    },
    title: "LingSante 3.1 Air VL",
    description:
        "Read medical text and images such as scans, skin photos and lab reports. A research model, not a medical device: have qualified professionals review its output.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    maxReferenceImages: 16,
    tools: true,
    reasoning: true,
    contextLength: 131072,
    isSpecialized: true,
} satisfies ModelDefinition;
