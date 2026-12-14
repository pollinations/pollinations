import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "stepfun/step-5";

export default {
    supportedParameters: CHAT_PARAMETERS.step5,
    aliases: [],
    provider: "vercel",
    publisher: "StepFun",
    category: "text",
    addedDate: new Date("2026-11-30").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        promptTextTokens: perMillion(1),
        promptCachedTokens: perMillion(0.1),
        completionTextTokens: perMillion(2.7),
    },
    title: "Step 5",
    description:
        "Agentic coding and long-document analysis with image input and tools.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    // Reasoning is mandatory, at low through max effort (default max).
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
