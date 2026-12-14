import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "moonshotai/kimi-k3.1-pro-highspeed";

export default {
    supportedParameters: CHAT_PARAMETERS.vercelKimiK31,
    aliases: [],
    provider: "vercel",
    publisher: "Moonshot AI",
    category: "text",
    addedDate: new Date("2026-10-23").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    // Vercel AI Gateway list rates (2026-11-03), no gateway fee. Twice the
    // Kimi K3.1 Pro rate. Moonshot AI is the only endpoint. Vercel reports
    // 5-minute cache writes in cache_creation_input_tokens at the input rate.
    cost: {
        promptTextTokens: perMillion(4),
        promptCachedTokens: perMillion(0.2),
        promptCacheWriteTokens: perMillion(4),
        completionTextTokens: perMillion(20),
    },
    title: "Kimi K3.1 Pro Highspeed",
    description:
        "Get fast feedback while working across a large codebase with screenshots and tools.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    tools: true,
    reasoning: true,
    contextLength: 1048576,
    isSpecialized: false,
} satisfies ModelDefinition;
