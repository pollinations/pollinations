import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "minimax/minimax-m4";

export default {
    supportedParameters: CHAT_PARAMETERS.vercelReasoningSampled,
    aliases: ["minimax-m4"],
    provider: "vercel",
    publisher: "MiniMax",
    category: "text",
    addedDate: new Date("2026-12-03").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    cost: {
        // Vercel AI Gateway list rates (2026-12-03), with no added fee.
        promptTextTokens: perMillion(0.8),
        promptCachedTokens: perMillion(0.05),
        completionTextTokens: perMillion(3.1),
    },
    title: "MiniMax M4",
    description:
        "Long-horizon coding across large codebases, with adjustable reasoning and image input.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1000000,
    isSpecialized: false,
} satisfies ModelDefinition;
