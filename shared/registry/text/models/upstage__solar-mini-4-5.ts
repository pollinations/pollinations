import { reportedTextCost } from "../../gemini-billing";
import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "upstage/solar-mini-4-5";

export default {
    supportedParameters: CHAT_PARAMETERS.solarMini45,
    aliases: [],
    provider: "openrouter",
    publisher: "Upstage",
    category: "text",
    addedDate: new Date("2026-12-04").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // OpenRouter launch rates through December 15 (UTC), including the
    // 5.5% credit fee. Settlement uses the actual provider receipt.
    cost: {
        promptTextTokens: perMillion(0.01) * 1.055,
        promptCachedTokens: perMillion(0.001) * 1.055,
        completionTextTokens: perMillion(0.04) * 1.055,
    },
    billing: { resolveTotalCost: reportedTextCost(1.055) },
    title: "Solar Mini 4.5",
    description:
        "Compact reasoning for coding and long documents, with tool calling and structured output.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 524288,
    maxCompletionTokens: 131072,
    isSpecialized: false,
} satisfies ModelDefinition;
