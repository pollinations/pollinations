import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "meta/muse-spark-open";

export default {
    supportedParameters: CHAT_PARAMETERS.fireworksMuseSparkOpen,
    aliases: [],
    provider: "fireworks",
    publisher: "Meta",
    category: "text",
    addedDate: new Date("2026-10-15").getTime(),
    paidOnly: false,
    priceMultiplier: 1,
    cost: {
        // Fireworks serverless standard rates, verified 2026-11-03 after the
        // preview ended. US-only capacity; Fireworks waives its premium.
        promptTextTokens: perMillion(1.25),
        promptCachedTokens: perMillion(0.15),
        completionTextTokens: perMillion(4.25),
    },
    title: "Muse Spark Open",
    description:
        "Adjust the reasoning effort while working on large coding projects with tools.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
