import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "moonshotai/kimi-k3.1-pro";

export default {
    supportedParameters: CHAT_PARAMETERS.vercelKimiK31,
    aliases: [],
    provider: "azure",
    publisher: "Moonshot AI",
    category: "text",
    addedDate: new Date("2026-10-23").getTime(),
    paidOnly: false,
    priceMultiplier: 0.75,
    // Microsoft Foundry pricing (Microsoft Tech Community, 2026-11-05): $2.30
    // input, $0.23 cached input and $11.50 output per 1M tokens. Azure
    // reports image input separately and no cache writes; both bill at the
    // input rate (cache writes come from the Vercel fallback).
    cost: {
        promptTextTokens: perMillion(2.3),
        promptCachedTokens: perMillion(0.23),
        promptCacheWriteTokens: perMillion(2.3),
        promptImageTokens: perMillion(2.3),
        completionTextTokens: perMillion(11.5),
    },
    title: "Kimi K3.1 Pro",
    description:
        "Use screenshots to guide code changes across a large project.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
