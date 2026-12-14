import { reportedInferencePortCost } from "../../inferenceport-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "inferenceport-ai/ipai-3-flash";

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
        // InferencePort /v1/models list price (2026-11-01): $0.40 per
        // million input and $1.60 per million output tokens.
        promptTextTokens: perMillion(0.4),
        completionTextTokens: perMillion(1.6),
    },
    billing: { resolveTotalCost: reportedInferencePortCost },
    title: "IPAI-3 Flash",
    description:
        "Fast, cost-efficient routing that escalates hard prompts to a verification pass",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: false,
    contextLength: 256000,
    isSpecialized: false,
} satisfies ModelDefinition;
