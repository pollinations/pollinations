import { reportedInferencePortCost } from "../../inferenceport-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inferenceport-ai/ipai-3-ultra";

export default {
    supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
    aliases: [],
    provider: "inferenceport",
    publisher: "InferencePort",
    category: "text",
    addedDate: new Date("2026-12-10").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // InferencePort /v1/models list price (2026-11-01): $5.50 per
        // million input and $20.00 per million output tokens.
        promptTextTokens: perMillion(5.5),
        completionTextTokens: perMillion(20),
    },
    billing: { resolveTotalCost: reportedInferencePortCost },
    title: "IPAI-3 Ultra",
    description:
        "Complex research and programming with multi-model evaluation and critical review",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: false,
    contextLength: 256000,
    isSpecialized: false,
} satisfies ModelDefinition;
