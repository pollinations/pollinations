import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "deepseek/deepseek-v4.1-flash-1017";

export default {
    // Azure accepts none, high and max for reasoning_effort.
    supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
    // Azure retired V4 Flash 0731 (2026-12-03) and V4.1 Flash (2026-12-15);
    // their IDs and aliases now call this release.
    aliases: [
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4.1-flash",
        "deepseek-v4",
        "deepseek-v4-flash",
        "deepseek-v4-lite",
        "deepseek-lite",
        "deepseek-flash",
        "deepseek",
    ],
    provider: "azure",
    publisher: "DeepSeek",
    category: "text",
    addedDate: new Date("2026-10-18").getTime(),
    // 0.5x matches the output price of the Azure V4.1 Flash route.
    priceMultiplier: 0.5,
    paidOnly: false,
    perUserRpm: 60,
    // Azure Sweden Central Global Standard Flash1017 meters (2026-11-01).
    cost: {
        promptTextTokens: perMillion(0.3),
        promptCachedTokens: perMillion(0.006),
        promptImageTokens: perMillion(0.3),
        completionTextTokens: perMillion(1.2),
    },
    title: "DeepSeek V4.1 Flash 1017",
    description:
        "Test coding, image analysis, and tool use against a fixed model release.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
