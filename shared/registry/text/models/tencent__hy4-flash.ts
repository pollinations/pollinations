import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "tencent/hy4-flash";

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
    aliases: [],
    provider: "fireworks",
    publisher: "Tencent",
    category: "text",
    addedDate: new Date("2026-11-16").getTime(),
    paidOnly: false,
    priceMultiplier: 1,
    cost: {
        // Fireworks list rates, checked 2026-11-25.
        promptTextTokens: perMillion(0.07),
        promptCachedTokens: perMillion(0.003),
        completionTextTokens: perMillion(0.281),
    },
    title: "Hy4 Flash",
    description:
        "Work on large coding tasks at low cost with images alongside the code.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 524288,
    isSpecialized: false,
} satisfies ModelDefinition;
