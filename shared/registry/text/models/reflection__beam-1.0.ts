import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "reflection/beam-1.0";

export default {
    supportedParameters: CHAT_PARAMETERS.vercelGlm54,
    aliases: [],
    provider: "vercel",
    publisher: "Reflection",
    category: "text",
    addedDate: new Date("2026-12-05").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Vercel AI Gateway's Reflection endpoint list rates (2026-12-06):
        // $0.125/M input, $0.015/M cache read, $0.40/M output. The Vercel
        // gateway adds no credit fee.
        promptTextTokens: perMillion(0.125),
        promptCachedTokens: perMillion(0.015),
        completionTextTokens: perMillion(0.4),
    },
    title: "Beam 1.0",
    description:
        "Reason through coding and long-horizon agent work with a 1M-token context.",
    inputModalities: ["text"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
