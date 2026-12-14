import type { FallbackDefinition } from "../../merge-fallbacks";
import { perMillion } from "../../price-helpers";
import { CHAT_PARAMETERS } from "../../text-parameters";

export const id = "moonshotai/kimi-k3.1-pro:vercel";
export const parent = "moonshotai/kimi-k3.1-pro";
export const order = 0;

export default {
    supportedParameters: CHAT_PARAMETERS.vercelKimiK31,
    provider: "vercel",
    addedDate: new Date("2026-11-06").getTime(),
    // Vercel AI Gateway list rates (2026-11-03), no gateway fee; cache
    // writes bill at the input rate (Moonshot 5-minute TTL).
    // https://ai-gateway.vercel.sh/v1/models/moonshotai/kimi-k3.1-pro/endpoints
    cost: {
        promptTextTokens: perMillion(2),
        promptCachedTokens: perMillion(0.2),
        promptCacheWriteTokens: perMillion(2),
        completionTextTokens: perMillion(10),
    },
} satisfies FallbackDefinition;
