import { reportedInferencePortCost } from "../../inferenceport-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inferenceport-ai/lightning-text-v2.1";

export default {
    supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
    aliases: [],
    provider: "inferenceport",
    publisher: "InferencePort",
    category: "text",
    addedDate: new Date("2026-10-02").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // InferencePort /v1/models list price (2026-10-02): $0.75 per
        // million input and output tokens, no cache discount.
        promptTextTokens: perMillion(0.75),
        completionTextTokens: perMillion(0.75),
    },
    billing: { resolveTotalCost: reportedInferencePortCost },
    title: "Lightning Text v2.1",
    description:
        "Route each prompt to a fast model, including Qwen3.8 27B, with support for images, tools, and JSON replies.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: false,
    contextLength: 128000,
    isSpecialized: false,
} satisfies ModelDefinition;
