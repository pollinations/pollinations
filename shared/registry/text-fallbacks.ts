import {
    defineCostVariants,
    longContextAtLeast,
    totalPromptTokens,
} from "./cost-variants";
import {
    openRouterGeminiBilling,
    reportedTextCost,
    VERCEL_EXA_SEARCH_BILLING,
} from "./gemini-billing";
import type { FallbackMap } from "./merge-fallbacks";
import {
    PERPLEXITY_WEB_SEARCH_BILLING,
    vercelSonarCost,
} from "./perplexity-billing";
import { jev116InputTokenCost, perMillion } from "./price-helpers";
import { CHAT_PARAMETERS } from "./text-parameters";

// Public chat-audio voices also accepted by direct OpenAI; amuch/dan are Azure-only.
const OPENAI_CHAT_AUDIO_VOICES = [
    "alloy",
    "echo",
    "fable",
    "onyx",
    "nova",
    "shimmer",
    "coral",
    "verse",
    "ballad",
    "ash",
    "sage",
];

/** Exact-checkpoint provider routes used when a text model's primary fails. */
export const TEXT_FALLBACKS = {
    "particle-ai/particle-1": {
        "particle-ai/particle-1:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(0.07) * 1.055,
                promptCachedTokens: perMillion(0.03) * 1.055,
                promptImageTokens: perMillion(0.07) * 1.055,
                completionTextTokens: perMillion(0.5) * 1.055,
            },
            // Customer pricing stays on the Vercel rate.
            billing: { resolveTotalCost: reportedTextCost(1.055) },
        },
    },
    "openai/gpt-5.5": {
        // Global rates are inferred by removing AWS's documented 10% regional
        // premium; using them before confirmation is a maintainer-approved risk.
        "openai/gpt-5.5:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-6.1-terra": {
        "openai/gpt-6.1-terra:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6.1-terra:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-audio-mini": {
        // Direct OpenAI retires this checkpoint on 2027-01-20.
        "openai/gpt-audio-mini:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            voices: OPENAI_CHAT_AUDIO_VOICES,
        },
    },
    "openai/gpt-audio-1.5": {
        "openai/gpt-audio-1.5:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            voices: OPENAI_CHAT_AUDIO_VOICES,
        },
    },
    "openai/gpt-5-nano": {
        "openai/gpt-5-nano:openrouter:azure": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(0.05) * 1.055,
                promptCachedTokens: perMillion(0.01) * 1.055,
                completionTextTokens: perMillion(0.4) * 1.055,
            },
        },
    },
    "qwen/qwen3-coder-30b-a3b-instruct": {
        "qwen/qwen3-coder-30b-a3b-instruct:aws": {
            provider: "aws",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(0.15),
                completionTextTokens: perMillion(0.6),
            },
        },
    },
    "perplexity/sonar": {
        "perplexity/sonar:vercel": {
            provider: "vercel",
            paidOnly: true,
            billing: {
                ...PERPLEXITY_WEB_SEARCH_BILLING,
                resolveTotalCost: vercelSonarCost,
            },
        },
    },
    "perplexity/pplx-decider-v1.3": {
        // Same Perplexity backend; covers gateway failures, not Perplexity outages.
        "perplexity/pplx-decider-v1.3:perplexity": {
            provider: "perplexity",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "nace-ai/drex-max-v2": {
        "nace-ai/drex-max-v2:openrouter:deepinfra": {
            provider: "openrouter",
            paidOnly: true,
            // OpenRouter's $0.06/M input rate plus the 5.5% credit-purchase fee.
            cost: {
                promptTextTokens: perMillion(0.06) * 1.055,
                promptCachedTokens: perMillion(0.06) * 1.055,
                promptImageTokens: perMillion(0.06) * 1.055,
                completionTextTokens: 0,
            },
        },
    },
    "liquid/d1.3-ultra": {
        "liquid/d1.3-ultra:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            // OpenRouter lists $0.042/M input; include its 5.5% funding fee.
            // Fallback is a separate gateway to the same Liquid backend.
            cost: {
                promptTextTokens: perMillion(0.042) * 1.055,
                promptCachedTokens: perMillion(0.042) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "liquid/d1.2": {
        // Same Liquid backend; covers gateway failures, not Liquid outages.
        "liquid/d1.2:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.02) * 1.055,
                promptCachedTokens: perMillion(0.02) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "microsoft/microsoft-decision-1": {
        // Same Azure backend; covers gateway failures, not Microsoft outages.
        "microsoft/microsoft-decision-1:vercel": {
            provider: "vercel",
            paidOnly: true,
            priceMultiplier: 1,
            // Vercel AI Gateway list price, the cheapest route.
            cost: {
                promptTextTokens: perMillion(0.042),
                completionTextTokens: perMillion(0),
            },
        },
        "microsoft/microsoft-decision-1:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            // OpenRouter list price plus its 5.5% credit fee.
            cost: {
                promptTextTokens: perMillion(0.042) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "microsoft/microsoft-decision-1.1": {
        // Same Azure backend; covers gateway failures, not Microsoft outages.
        "microsoft/microsoft-decision-1.1:vercel": {
            provider: "vercel",
            paidOnly: true,
            priceMultiplier: 1,
            // Vercel AI Gateway list price, the cheapest route.
            cost: {
                promptTextTokens: perMillion(0.042),
                completionTextTokens: perMillion(0),
            },
        },
        "microsoft/microsoft-decision-1.1:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            // OpenRouter list price plus its 5.5% credit fee.
            cost: {
                promptTextTokens: perMillion(0.042) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "anthropic/claude-opus-5": {
        // Anthropic's global rates equal the Bedrock global sheet (2026-10-24).
        "anthropic/claude-opus-5:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
        },
    },
    "google/gemini-decision-1": {
        "google/gemini-decision-1:openrouter:ai-studio": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptAudioTokens: perMillion(0.1) * 1.055,
                promptImageTokens: perMillion(0.1) * 1.055,
                promptVideoTokens: perMillion(0.1) * 1.055,
                promptTextTokens: perMillion(0.1) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "google/gemini-decision-2": {
        "google/gemini-decision-2:openrouter:vertex-global": {
            provider: "openrouter",
            paidOnly: true,
            // Includes OpenRouter's 5.5% credit fee. Callers keep the Google quote.
            cost: {
                promptAudioTokens: perMillion(0.1) * 1.055,
                promptImageTokens: perMillion(0.1) * 1.055,
                promptVideoTokens: perMillion(0.1) * 1.055,
                promptTextTokens: perMillion(0.1) * 1.055,
                completionTextTokens: 0,
            },
            billing: { resolveTotalCost: reportedTextCost(1.055) },
        },
    },
    "openai/gpt-6-luna-decisions": {
        "openai/gpt-6-luna-decisions:openai": {
            provider: "openai",
            paidOnly: true,
        },
        // Same OpenAI backend; covers direct-route failures, not OpenAI outages.
        "openai/gpt-6-luna-decisions:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(0.1) * 1.055,
                completionTextTokens: perMillion(0),
                promptCachedTokens: perMillion(0),
                promptCacheWriteTokens: perMillion(0),
            },
            // OpenRouter's flat rate must not inherit OpenAI's context tier.
            costVariants: undefined,
            selectCostVariant: undefined,
            costVariantMetadata: undefined,
            defaultCostVariantLabel: undefined,
            pricingDimensions: undefined,
        },
    },
    "minimax/minimax-m4": {
        "minimax/minimax-m4:vercel": {
            provider: "vercel",
            paidOnly: true,
        },
        // OpenRouter adds its 5.5% credit fee.
        "minimax/minimax-m4:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.8) * 1.055,
                promptCachedTokens: perMillion(0.05) * 1.055,
                completionTextTokens: perMillion(3.1) * 1.055,
            },
        },
    },
    "inclusionai/ling-3.2-flash": {
        // DeepInfra is OpenRouter's only host for this model, so this covers
        // direct-route failures, not a DeepInfra outage.
        "inclusionai/ling-3.2-flash:openrouter": {
            supportedParameters: CHAT_PARAMETERS.openRouterLing32,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-24").getTime(),
            // The same rates plus OpenRouter's 5.5% credit fee.
            cost: {
                promptTextTokens: perMillion(0.3) * 1.055,
                promptCachedTokens: perMillion(0.06) * 1.055,
                completionTextTokens: perMillion(0.9) * 1.055,
            },
        },
    },
    "stepfun/step-5": {
        // Separate gateway to StepFun. Fallback cost includes the credit fee.
        "stepfun/step-5:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(1) * 1.055,
                promptCachedTokens: perMillion(0.1) * 1.055,
                completionTextTokens: perMillion(2.7) * 1.055,
            },
        },
    },
    "anthropic/claude-sonnet-4.6": {
        // Anthropic's global rates equal the Bedrock global sheet (2026-10-24).
        "anthropic/claude-sonnet-4.6:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
        },
    },
    "stepfun/step-3.7-flash": {
        // StepFun's own endpoint through Vercel's AI Gateway at the posted base rates.
        "stepfun/step-3.7-flash:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(0.2),
                promptCachedTokens: perMillion(0.04),
                completionTextTokens: perMillion(1.15),
            },
        },
    },
    "openai/gpt-oss-20b": {
        // Parasail through OpenRouter, at Parasail's posted rate plus
        // OpenRouter's 5.5% fee: slightly above the DeepInfra price. Parasail
        // returns strict JSON-schema answers in `content` where DeepInfra,
        // CoreWeave and Bedrock Mantle often leave them in the reasoning.
        "openai/gpt-oss-20b:openrouter:parasail": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-06").getTime(),
            cost: {
                promptTextTokens: perMillion(0.03) * 1.055,
                promptCachedTokens: perMillion(0.02) * 1.055,
                completionTextTokens: perMillion(0.15) * 1.055,
            },
        },
    },
    "openai/gpt-4o-mini": {
        "openai/gpt-4o-mini:openrouter:openai": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.15) * 1.055,
                promptCachedTokens: perMillion(0.075) * 1.055,
                completionTextTokens: perMillion(0.6) * 1.055,
            },
        },
    },
    "openai/gpt-5.4-nano": {
        "openai/gpt-5.4-nano:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "inclusionai/ling-3.0-flash-vl": {
        "inclusionai/ling-3.0-flash-vl:openrouter:deepinfra-fp4": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.openRouterLing,
            // Covers a direct API outage. Both routes use DeepInfra.
            cost: {
                promptTextTokens: perMillion(0.06) * 1.055,
                promptCachedTokens: perMillion(0.012) * 1.055,
                promptImageTokens: perMillion(0.06) * 1.055,
                promptVideoTokens: perMillion(0.06) * 1.055,
                completionTextTokens: perMillion(0.18) * 1.055,
            },
        },
    },
    "reflection/beam-1.0": {
        // Separate gateway for a Vercel outage. The pinned endpoints cost more
        // than the Vercel route, so fallback traffic is an accepted loss.
        "reflection/beam-1.0:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.openRouterBeam,
            cost: {
                promptTextTokens: perMillion(0.3) * 1.055,
                promptCachedTokens: perMillion(0.05) * 1.055,
                completionTextTokens: perMillion(1) * 1.055,
            },
            billing: { resolveTotalCost: reportedTextCost(1.055) },
        },
    },
    "inclusionai/lingsante-3.1-air-vl": {
        // Covers a direct API outage. Both routes use DeepInfra; the 5.5%
        // OpenRouter fee makes fallback traffic an accepted loss.
        "inclusionai/lingsante-3.1-air-vl:openrouter:deepinfra-fp4": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.openRouterLing32,
            cost: {
                promptTextTokens: perMillion(0.12) * 1.055,
                promptCachedTokens: perMillion(0.024) * 1.055,
                promptImageTokens: perMillion(0.12) * 1.055,
                completionTextTokens: perMillion(0.36) * 1.055,
            },
            billing: { resolveTotalCost: reportedTextCost(1.055) },
        },
    },
    "inclusionai/ling-3.1-flash": {
        "inclusionai/ling-3.1-flash:vercel:novita": {
            provider: "vercel",
            paidOnly: true,
            // Same Novita checkpoint through a separate gateway, which adds
            // no fee. Vercel still listed it free on 2026-10-13.
            cost: {
                promptTextTokens: perMillion(0.3),
                promptCachedTokens: perMillion(0.06),
                completionTextTokens: perMillion(0.9),
            },
        },
    },
    // OpenRouter Alibaba routes cover gateway failures, not Alibaba-wide outages.
    // Max currently requires reasoning and rejects forced tool choice.
    "openai/gpt-5.6-sol": {
        "openai/gpt-5.6-sol:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "baseten/bison-1": {
        // Both gateways use Baseten. This covers gateway failures.
        "baseten/bison-1:openrouter:baseten": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.1) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "baseten/groundhog-1": {
        // Both gateways use Baseten. This covers gateway failures.
        "baseten/groundhog-1:openrouter:baseten": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.035) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "typesafe/jev-1.14": {
        // Same TypeSafe backend; covers gateway failures, not TypeSafe outages.
        "typesafe/jev-1.14:openrouter:typesafe": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.042) * 1.055,
                completionTextTokens: perMillion(0),
            },
        },
    },
    "typesafe/jev-1.16": {
        "typesafe/jev-1.16:openrouter:typesafe": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                get promptTextTokens() {
                    return jev116InputTokenCost() * 1.055;
                },
                completionTextTokens: 0,
            },
            billing: { resolveTotalCost: reportedTextCost(1.055) },
        },
    },
    "openai/gpt-5.6-luna": {
        "openai/gpt-5.6-luna:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-5.6-luna:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "qwen/qwen4-35b-a3b": {
        // Vercel AI Gateway lists the same Alibaba rates, with no gateway fee.
        "qwen/qwen4-35b-a3b:vercel": {
            supportedParameters: CHAT_PARAMETERS.vercelQwen4Max,
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-04").getTime(),
            cost: {
                promptTextTokens: perMillion(0.06),
                promptCachedTokens: perMillion(0.003),
                promptCacheWriteTokens: perMillion(0.075),
                completionTextTokens: perMillion(0.36),
            },
        },
    },
    "qwen/qwen4-max": {
        "qwen/qwen4-max:alibaba": {
            provider: "alibaba",
            paidOnly: true,
            supportsExplicitPromptCache: true,
            supportsCombinedPenalties: true,
        },
        // Vercel AI Gateway lists the same Alibaba rates, with no gateway fee.
        "qwen/qwen4-max:vercel": {
            supportedParameters: CHAT_PARAMETERS.vercelQwen4Max,
            provider: "vercel",
            paidOnly: true,
            supportsExplicitPromptCache: true,
            supportsCombinedPenalties: true,
            addedDate: new Date("2026-11-16").getTime(),
            cost: {
                promptTextTokens: perMillion(1.5),
                promptCachedTokens: perMillion(0.075),
                promptCacheWriteTokens: perMillion(1.875),
                completionTextTokens: perMillion(4.5),
            },
        },
    },
    "qwen/qwen3.8-max": {
        "qwen/qwen3.8-max:openrouter:alibaba": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.qwen38Max,
            cost: {
                promptTextTokens: perMillion(2) * 1.055,
                promptCachedTokens: perMillion(0.25) * 1.055,
                promptCacheWriteTokens: perMillion(2.5) * 1.055,
                promptImageTokens: perMillion(2) * 1.055,
                promptVideoTokens: perMillion(2) * 1.055,
                completionTextTokens: perMillion(6) * 1.055,
            },
            // Alibaba's direct explicit-cache rate does not apply to OpenRouter.
            costVariants: undefined,
            selectCostVariant: undefined,
            costVariantMetadata: undefined,
            defaultCostVariantLabel: undefined,
            pricingDimensions: undefined,
        },
    },
    "openai/gpt-5.3-codex": {
        "openai/gpt-5.3-codex:openai": {
            // OpenAI retires this route on 2027-04-01.
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(1.75),
                promptCachedTokens: perMillion(0.175),
                completionTextTokens: perMillion(14),
            },
        },
    },
    "openai/gpt-6-astra": {
        "openai/gpt-6-astra:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6-astra:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-6-sol": {
        "openai/gpt-6-sol:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6-sol:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            maxCompletionTokens: 128_000,
        },
    },
    "openai/gpt-5.4": {
        "openai/gpt-5.4:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-5.4:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            maxCompletionTokens: 128_000,
            supportedParameters: CHAT_PARAMETERS.azureResponses,
            supportsLogprobs: false,
            supportsChatVerbosity: false,
            supportsExplicitPromptCache: false,
        },
    },
    "openai/gpt-6.1-sol": {
        "openai/gpt-6.1-sol:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6.1-sol:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-6.3-astra": {
        "openai/gpt-6.3-astra:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-6.2-astra": {
        "openai/gpt-6.2-astra:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6.2-astra:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-6.2-sol": {
        "openai/gpt-6.2-sol:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6.2-sol:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-6-luna": {
        "openai/gpt-6-luna:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-6-luna:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "x-ai/grok-4.6": {
        "x-ai/grok-4.6:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-24").getTime(),
            // AWS global Standard rates (2026-10-30), with no context surcharge.
            cost: {
                promptTextTokens: perMillion(2),
                promptCachedTokens: perMillion(0.5),
                promptImageTokens: perMillion(2),
                completionTextTokens: perMillion(6),
            },
        },
    },
    "openai/gpt-5.4-mini": {
        "openai/gpt-5.4-mini:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "x-ai/grok-4.7": {
        // Azure US DataZone: 10% above Global, paid by Azure credits (2026-12-09).
        "x-ai/grok-4.7:azure:datazone": {
            provider: "azure",
            paidOnly: false,
            addedDate: new Date("2026-12-09").getTime(),
            cost: {
                promptTextTokens: perMillion(2.2),
                promptCachedTokens: perMillion(0.55),
                promptImageTokens: perMillion(2.2),
                completionTextTokens: perMillion(6.6),
            },
            ...defineCostVariants(
                {
                    long_context: {
                        promptTextTokens: perMillion(4.4),
                        promptCachedTokens: perMillion(1.1),
                        promptImageTokens: perMillion(4.4),
                        completionTextTokens: perMillion(13.2),
                    },
                },
                longContextAtLeast(200_000),
                {
                    long_context: {
                        label: "Long context (≥200K)",
                        description:
                            "Azure doubles text, cached, and output rates for the whole request.",
                    },
                },
                "<200K context",
            ),
        },
        // Last resort: direct xAI is paid in cash, not Azure credits.
        "x-ai/grok-4.7:xai": {
            provider: "xai",
            paidOnly: true,
            addedDate: new Date("2026-10-12").getTime(),
            // Direct xAI retains its own 200K+ provider cost tier.
            cost: {
                promptTextTokens: perMillion(2),
                promptCachedTokens: perMillion(0.5),
                promptImageTokens: perMillion(2),
                completionTextTokens: perMillion(6),
            },
            ...defineCostVariants(
                {
                    long_context: {
                        promptTextTokens: perMillion(4),
                        promptCachedTokens: perMillion(1),
                        promptImageTokens: perMillion(4),
                        completionTextTokens: perMillion(12),
                    },
                },
                longContextAtLeast(200_000),
                {
                    long_context: {
                        label: "Long context (≥200K)",
                        description:
                            "xAI doubles text, cached, and output rates for the whole request.",
                    },
                },
                "<200K context",
            ),
        },
    },
    "xiaomi/mimo-v2.6-flash": {
        "xiaomi/mimo-v2.6-flash:deepinfra": {
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-10-10").getTime(),
            // DeepInfra standard rates verified 2026-11-11; the 35% discount ended.
            // Callers keep the Novita quote.
            cost: {
                promptTextTokens: perMillion(0.14),
                promptCachedTokens: perMillion(0.0028),
                completionTextTokens: perMillion(0.28),
            },
        },
    },
    "xiaomi/mimo-v2.6-pro": {
        "xiaomi/mimo-v2.6-pro:deepinfra": {
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-10-10").getTime(),
            // DeepInfra current discounted rates verified 2026-10-24. Callers keep the Novita quote.
            cost: {
                promptTextTokens: perMillion(0.387),
                promptCachedTokens: perMillion(0.00324),
                completionTextTokens: perMillion(0.783),
            },
        },
    },
    "openai/gpt-5.6-terra": {
        "openai/gpt-5.6-terra:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
        },
        "openai/gpt-5.6-terra:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "deepseek/deepseek-v4.1-flash-1017": {
        // Fireworks standard serverless rates (2026-10-18).
        "deepseek/deepseek-v4.1-flash-1017:fireworks": {
            supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
            provider: "fireworks",
            // Fireworks runs on prepaid credit, so Quest credit can use it.
            paidOnly: false,
            addedDate: new Date("2026-11-16").getTime(),
            cost: {
                promptTextTokens: perMillion(0.3),
                promptCachedTokens: perMillion(0.006),
                completionTextTokens: perMillion(1.2),
            },
        },
    },
    "deepseek/deepseek-v4.1-flash-1214": {
        // OpenRouter's Cloudflare endpoint, pinned off the DeepSeek endpoint
        // whose weekday peak is higher (2026-12-15). Includes the 5.5% credit
        // fee.
        "deepseek/deepseek-v4.1-flash-1214:openrouter": {
            supportedParameters: CHAT_PARAMETERS.openRouterDeepseekV41Flash1214,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-15").getTime(),
            cost: {
                promptTextTokens: perMillion(0.15) * 1.055,
                promptCachedTokens: perMillion(0.003) * 1.055,
                completionTextTokens: perMillion(0.6) * 1.055,
            },
        },
    },
    "minimax/minimax-m3": {
        "minimax/minimax-m3:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
            provider: "deepinfra",
            paidOnly: true,
            // https://deepinfra.com/MiniMaxAI/MiniMax-M3 (2026-10-07).
            cost: {
                promptTextTokens: perMillion(0.28),
                promptCachedTokens: perMillion(0.056),
                completionTextTokens: perMillion(1.1),
            },
        },
    },
    "minimax/minimax-m3.1-flash": {
        "minimax/minimax-m3.1-flash:vercel:inference-net": {
            provider: "vercel",
            paidOnly: true,
            fallbackOnStatuses: [429],
            contextLength: 1_000_000,
            maxCompletionTokens: 524_288,
            cost: {
                promptTextTokens: perMillion(0.1),
                promptCachedTokens: perMillion(0.005),
                completionTextTokens: perMillion(0.5),
            },
        },
    },
    "qwen/qwen3.7-plus": {
        "qwen/qwen3.7-plus:openrouter:alibaba": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.qwen37,
            // OpenRouter's Alibaba endpoint (2026-12-23), including the 5.5%
            // credit fee. It raises all token rates at 256K prompt tokens and
            // folds image tokens into prompt tokens.
            cost: {
                promptTextTokens: perMillion(0.4) * 1.055,
                promptCachedTokens: perMillion(0.08) * 1.055,
                promptCacheWriteTokens: perMillion(0.5) * 1.055,
                promptImageTokens: perMillion(0.4) * 1.055,
                completionTextTokens: perMillion(1.6) * 1.055,
            },
            ...defineCostVariants(
                {
                    long_context: {
                        promptTextTokens: perMillion(1.2) * 1.055,
                        promptCachedTokens: perMillion(0.24) * 1.055,
                        promptCacheWriteTokens: perMillion(1.5) * 1.055,
                        promptImageTokens: perMillion(1.2) * 1.055,
                        completionTextTokens: perMillion(4.8) * 1.055,
                    },
                },
                longContextAtLeast(256_000),
                {
                    long_context: {
                        label: "Long context (256K+)",
                        description:
                            "At least 256,000 prompt tokens; the higher rates apply to the whole request.",
                    },
                },
                "<256K context",
                [
                    {
                        key: "context",
                        label: "Context",
                        unit: "tokens",
                        values: { "": "<256K", long_context: "≥256K" },
                    },
                ],
            ),
        },
    },
    "qwen/qwen3.7-flash": {
        "qwen/qwen3.7-flash:openrouter:alibaba": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.openRouterQwen37Flash,
            // OpenRouter's min_prompt_tokens overrides apply from 32K and 256K
            // total prompt tokens.
            cost: {
                promptTextTokens: perMillion(0.03) * 1.055,
                promptCachedTokens: perMillion(0.006) * 1.055,
                promptCacheWriteTokens: perMillion(0.038) * 1.055,
                promptImageTokens: perMillion(0.03) * 1.055,
                promptVideoTokens: perMillion(0.03) * 1.055,
                completionTextTokens: perMillion(0.13) * 1.055,
            },
            ...defineCostVariants(
                {
                    context_32k: {
                        promptTextTokens: perMillion(0.1) * 1.055,
                        promptCachedTokens: perMillion(0.02) * 1.055,
                        promptCacheWriteTokens: perMillion(0.125) * 1.055,
                        promptImageTokens: perMillion(0.1) * 1.055,
                        promptVideoTokens: perMillion(0.1) * 1.055,
                        completionTextTokens: perMillion(0.4) * 1.055,
                    },
                    context_256k: {
                        promptTextTokens: perMillion(0.2) * 1.055,
                        promptCachedTokens: perMillion(0.04) * 1.055,
                        promptCacheWriteTokens: perMillion(0.25) * 1.055,
                        promptImageTokens: perMillion(0.2) * 1.055,
                        promptVideoTokens: perMillion(0.2) * 1.055,
                        completionTextTokens: perMillion(0.8) * 1.055,
                    },
                },
                ({ usage }) => {
                    const promptTokens = totalPromptTokens(usage);
                    if (promptTokens >= 256_000) return "context_256k";
                    if (promptTokens >= 32_000) return "context_32k";
                    return undefined;
                },
                {
                    context_32k: {
                        label: "32K+ context",
                        description:
                            "At least 32,000 prompt tokens; the higher rates apply to the whole request.",
                    },
                    context_256k: {
                        label: "256K+ context",
                        description:
                            "At least 256,000 prompt tokens; the highest rates apply to the whole request.",
                    },
                },
                "<32K context",
            ),
        },
    },
    "qwen/qwen3.8-flash": {
        "qwen/qwen3.8-flash:openrouter:alibaba": {
            provider: "openrouter",
            paidOnly: true,
            supportedParameters: CHAT_PARAMETERS.qwen38Max,
            // OpenRouter Alibaba route rates, equal to the Alibaba Singapore list
            // price with a single 0-1M context tier (2026-09-05). OpenRouter
            // publishes one prompt rate and no separate image/video rates.
            cost: {
                promptTextTokens: perMillion(0.15) * 1.055,
                promptCachedTokens: perMillion(0.016) * 1.055,
                promptCacheWriteTokens: perMillion(0.2) * 1.055,
                promptImageTokens: perMillion(0.15) * 1.055,
                promptVideoTokens: perMillion(0.15) * 1.055,
                completionTextTokens: perMillion(0.47) * 1.055,
            },
        },
    },
    "moonshotai/kimi-k2.6": {
        "moonshotai/kimi-k2.6:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(0.75),
                promptCachedTokens: perMillion(0.15),
                promptImageTokens: perMillion(0.75),
                completionTextTokens: perMillion(3.5),
            },
        },
    },
    "amazon/ergo-1.0": {
        // Vercel routes to Bedrock at the same global rates.
        "amazon/ergo-1.0:vercel": {
            provider: "vercel",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(1),
                promptCachedTokens: perMillion(0.03),
                promptCacheWriteTokens: perMillion(1.25),
                completionTextTokens: perMillion(3),
            },
        },
    },
    "moonshotai/kimi-k3": {
        // Fireworks on Azure Foundry: its Global meters equal the Baseten
        // primary's (2026-12-09), so the route keeps the primary's cost.
        "moonshotai/kimi-k3:azure:fireworks": {
            provider: "azure",
            paidOnly: false,
            addedDate: new Date("2026-12-09").getTime(),
        },
    },
    "meta/llama-3.3-70b-instruct": {
        "meta/llama-3.3-70b-instruct:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfra,
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(0.1),
                completionTextTokens: perMillion(0.32),
            },
        },
    },
    "meta/llama-4-maverick": {
        "meta/llama-4-maverick:openrouter:parasail-fp8": {
            provider: "openrouter",
            paidOnly: true,
            contextLength: 524288,
            maxCompletionTokens: 32768,
            // Parasail FP8 rates plus OpenRouter's 5.5% credit-purchase fee.
            cost: {
                promptTextTokens: perMillion(0.35) * 1.055,
                promptCachedTokens: perMillion(0.17) * 1.055,
                completionTextTokens: perMillion(1) * 1.055,
            },
        },
    },
    "mistralai/mistral-large-4": {
        "mistralai/mistral-large-4:mistral": {
            provider: "mistral",
            paidOnly: true,
            addedDate: new Date("2026-11-12").getTime(),
            // Mistral direct API standard rates.
            cost: {
                promptTextTokens: perMillion(0.7),
                promptCachedTokens: perMillion(0.07),
                completionTextTokens: perMillion(2.1),
            },
        },
    },
    "mistralai/mistral-large-3": {
        "mistralai/mistral-large-3:aws": {
            supportedParameters: CHAT_PARAMETERS.mistralLarge,
            provider: "aws",
            paidOnly: true,
            // Bedrock US Standard reports image input in the prompt total.
            cost: {
                promptTextTokens: perMillion(0.5),
                completionTextTokens: perMillion(1.5),
            },
        },
    },
    "moonshotai/kimi-k3.2-flash": {
        "moonshotai/kimi-k3.2-flash:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-25").getTime(),
            // OpenRouter's Moonshot AI rates (2026-12-25) plus its 5.5% fee.
            cost: {
                promptTextTokens: perMillion(0.3) * 1.055,
                promptCachedTokens: perMillion(0.006) * 1.055,
                promptCacheWriteTokens: perMillion(0.3) * 1.055,
                promptImageTokens: perMillion(0.3) * 1.055,
                completionTextTokens: perMillion(1.2) * 1.055,
            },
        },
    },
    "moonshotai/kimi-k3.1-pro": {
        "moonshotai/kimi-k3.1-pro:fireworks": {
            provider: "fireworks",
            paidOnly: false,
            supportsExplicitPromptCache: false,
            addedDate: new Date("2026-12-29").getTime(),
            cost: {
                promptTextTokens: perMillion(2),
                promptCachedTokens: perMillion(0.2),
                completionTextTokens: perMillion(10),
            },
        },
        "moonshotai/kimi-k3.1-pro:vercel": {
            supportedParameters: CHAT_PARAMETERS.vercelKimiK31,
            provider: "vercel",
            paidOnly: true,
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
        },
    },
    "moonshotai/kimi-k3.1-pro-highspeed": {
        "moonshotai/kimi-k3.1-pro-highspeed:vercel": {
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-13").getTime(),
            // Vercel AI Gateway list rates (2026-11-03), no gateway fee.
            // Moonshot AI is the only endpoint. Vercel reports 5-minute cache
            // writes in cache_creation_input_tokens at the input rate.
            cost: {
                promptTextTokens: perMillion(4),
                promptCachedTokens: perMillion(0.2),
                promptCacheWriteTokens: perMillion(4),
                completionTextTokens: perMillion(20),
            },
        },
    },
    "tencent/hy4.1-flash": {
        "tencent/hy4.1-flash:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraNemotron,
            provider: "deepinfra",
            paidOnly: true,
            contextLength: 1048576,
            // List rates; DeepInfra was discounting them 20% on 2026-12-28.
            // https://deepinfra.com/tencent/Hy4.1-flash/api
            cost: {
                promptTextTokens: perMillion(0.07),
                promptCachedTokens: perMillion(0.003),
                completionTextTokens: perMillion(0.281),
            },
        },
    },
    "tencent/hy4-flash": {
        "tencent/hy4-flash:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
            provider: "deepinfra",
            paidOnly: true,
            contextLength: 1048576,
            // https://deepinfra.com/tencent/Hy4-flash/api
            cost: {
                promptTextTokens: perMillion(0.07),
                promptCachedTokens: perMillion(0.003),
                completionTextTokens: perMillion(0.281),
            },
        },
    },
    "tencent/hy4": {
        // Tencent's discount doesn't apply here: this route costs about 1.9x
        // what the caller pays while the discount lasts.
        "tencent/hy4:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
            provider: "deepinfra",
            paidOnly: true,
            contextLength: 1048576,
            // https://deepinfra.com/tencent/Hy4/api
            cost: {
                promptTextTokens: perMillion(0.834),
                promptCachedTokens: perMillion(0.042),
                completionTextTokens: perMillion(2.501),
            },
        },
    },
    "mistralai/mistral-small-3.2": {
        "mistralai/mistral-small-3.2:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfra,
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-09-02").getTime(),
            // This bypasses OpenRouter but deliberately keeps DeepInfra as the
            // inference provider, so it covers gateway/transport failures, not
            // a DeepInfra-wide outage or rate limit.
            // Direct DeepInfra is $0.075/M input and $0.20/M output, above the
            // public quote, which follows OpenRouter's flex rate.
            cost: {
                promptTextTokens: perMillion(0.075),
                completionTextTokens: perMillion(0.2),
            },
        },
    },
    "google/gemma-4-26b-a4b-it": {
        "google/gemma-4-26b-a4b-it:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(0.07),
                promptImageTokens: perMillion(0.07),
                completionTextTokens: perMillion(0.34),
            },
        },
    },
    "google/gemma-4-31b-it": {
        "google/gemma-4-31b-it:openrouter:primeintellect-fp8": {
            supportedParameters: CHAT_PARAMETERS.openRouterGemma,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-24").getTime(),
            maxCompletionTokens: 16384,
            supportsMultipleChoices: false,
            // Prime Intellect rates plus OpenRouter's 5.5% credit fee.
            cost: {
                promptTextTokens: perMillion(0.097) * 1.055,
                promptCachedTokens: perMillion(0.049) * 1.055,
                promptImageTokens: perMillion(0.097) * 1.055,
                completionTextTokens: perMillion(0.163) * 1.055,
            },
        },
    },
    "anthropic/claude-opus-4.6": {
        "anthropic/claude-opus-4.6:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-12-15").getTime(),
        },
    },
    "anthropic/claude-opus-4.7": {
        "anthropic/claude-opus-4.7:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-12-15").getTime(),
        },
    },
    "meta/llama-4-scout": {
        "meta/llama-4-scout:deepinfra:priority": {
            provider: "deepinfra",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-10-24").getTime(),
            // Priority recovers standard-pool overloads. Callers retain the primary quote.
            cost: {
                promptTextTokens: perMillion(0.15),
                promptImageTokens: perMillion(0.15),
                completionTextTokens: perMillion(0.45),
            },
        },
    },
    "x-ai/grok-4.20": {
        "x-ai/grok-4.20:openrouter:xai-zdr": {
            supportedParameters: CHAT_PARAMETERS.openRouterGrok420,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(1.25) * 1.055,
                promptCachedTokens: perMillion(0.2) * 1.055,
                promptImageTokens: perMillion(1.25) * 1.055,
                completionTextTokens: perMillion(2.5) * 1.055,
            },
            ...defineCostVariants(
                {
                    long_context: {
                        promptTextTokens: perMillion(2.5) * 1.055,
                        promptCachedTokens: perMillion(0.4) * 1.055,
                        promptImageTokens: perMillion(2.5) * 1.055,
                        completionTextTokens: perMillion(5) * 1.055,
                    },
                },
                longContextAtLeast(200_000),
                {
                    long_context: {
                        label: "Long context (≥200K)",
                        description:
                            "OpenRouter xAI long-context pricing applies to the whole request.",
                    },
                },
                "<200K context",
            ),
        },
    },
    "x-ai/grok-4.3": {
        "x-ai/grok-4.3:openrouter:xai-zdr": {
            supportedParameters: CHAT_PARAMETERS.openRouterGrok43,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(1.25) * 1.055,
                promptCachedTokens: perMillion(0.2) * 1.055,
                promptImageTokens: perMillion(1.25) * 1.055,
                completionTextTokens: perMillion(2.5) * 1.055,
            },
            ...defineCostVariants(
                {
                    long_context: {
                        promptTextTokens: perMillion(2.5) * 1.055,
                        promptCachedTokens: perMillion(0.4) * 1.055,
                        promptImageTokens: perMillion(2.5) * 1.055,
                        completionTextTokens: perMillion(5) * 1.055,
                    },
                },
                longContextAtLeast(200_000),
                {
                    long_context: {
                        label: "Long context (≥200K)",
                        description:
                            "OpenRouter xAI long-context pricing applies to the whole request.",
                    },
                },
                "<200K context",
            ),
        },
    },
    "anthropic/claude-haiku-4.5": {
        "anthropic/claude-haiku-4.5:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-12-15").getTime(),
        },
    },
    "anthropic/claude-haiku-5.5": {
        "anthropic/claude-haiku-5.5:aws": {
            priceMultiplier: 1,
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-15").getTime(),
        },
    },
    "anthropic/claude-opus-5.5": {
        "anthropic/claude-opus-5.5:aws": {
            priceMultiplier: 1,
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-15").getTime(),
        },
    },
    "anthropic/claude-sonnet-5.5": {
        "anthropic/claude-sonnet-5.5:aws": {
            priceMultiplier: 1,
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-15").getTime(),
        },
    },
    "anthropic/claude-opus-5.6": {
        // Anthropic lists no Bedrock id for Opus 5.6 yet (2026-12-21); the id
        // follows the 5.5 pattern and is unverified.
        "anthropic/claude-opus-5.6:aws": {
            priceMultiplier: 1,
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-12-21").getTime(),
        },
    },
    "anthropic/claude-sonnet-5.6": {
        "anthropic/claude-sonnet-5.6:aws": {
            priceMultiplier: 1,
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-12-21").getTime(),
        },
    },
    "anthropic/claude-fable-5.1": {
        "anthropic/claude-fable-5.1:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-15").getTime(),
        },
    },
    "anthropic/claude-sonnet-5": {
        // Anthropic's global rates equal the Bedrock global sheet (2026-10-24).
        "anthropic/claude-sonnet-5:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
        },
    },
    "anthropic/claude-opus-5.5:fast": {
        "anthropic/claude-opus-5.5:fast:openrouter:anthropic-fast": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
            // OpenRouter's anthropic/fast endpoint, plus the 5.5% credit fee.
            cost: {
                promptTextTokens: perMillion(8) * 1.055,
                promptCachedTokens: perMillion(0.4) * 1.055,
                promptCacheWriteTokens: perMillion(10) * 1.055,
                completionTextTokens: perMillion(40) * 1.055,
            },
        },
    },
    "anthropic/claude-fable-5": {
        "anthropic/claude-fable-5:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.openRouterOpus,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(10) * 1.055,
                promptCachedTokens: perMillion(1) * 1.055,
                promptCacheWriteTokens: perMillion(12.5) * 1.055,
                completionTextTokens: perMillion(50) * 1.055,
            },
        },
    },
    "meta/muse-glimmer-30b": {
        "meta/muse-glimmer-30b:openrouter:together": {
            supportedParameters: CHAT_PARAMETERS.openRouterMuseGlimmer,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-09-23").getTime(),
            cost: {
                // OpenRouter Together rates (2026-09-23), including the
                // account's 5.5% credit-purchase fee. Costs more than the
                // primary; Phala was cheaper but rate-limited bursts.
                promptTextTokens: perMillion(0.35) * 1.055,
                promptCachedTokens: perMillion(0.04) * 1.055,
                promptImageTokens: perMillion(0.35) * 1.055,
                completionTextTokens: perMillion(1.5) * 1.055,
            },
        },
    },
    "meta/muse-spark-open": {
        // Same model on BaseTen through Vercel's AI Gateway, which adds no
        // fee. Covers Fireworks failures.
        "meta/muse-spark-open:vercel:baseten": {
            // Vercel lists the same parameters as for Muse Wonder (2026-10-23).
            supportedParameters: CHAT_PARAMETERS.vercelMuseWonder,
            provider: "vercel",
            paidOnly: true,
            // Vercel AI Gateway BaseTen rates (2026-10-23).
            cost: {
                promptTextTokens: perMillion(1.25),
                promptCachedTokens: perMillion(0.15),
                completionTextTokens: perMillion(4.25),
            },
        },
    },
    "meta/muse-wonder-1.0": {
        "meta/muse-wonder-1.0:openrouter:meta": {
            supportedParameters: CHAT_PARAMETERS.openRouterMuseWonder,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-24").getTime(),
            // Same rates plus OpenRouter's 5.5% credit fee. Same Meta-hosted
            // model; covers Vercel failures, not Meta outages.
            cost: {
                promptTextTokens: perMillion(4) * 1.055,
                promptCachedTokens: perMillion(0.2) * 1.055,
                promptImageTokens: perMillion(4) * 1.055,
                completionTextTokens: perMillion(20) * 1.055,
            },
        },
    },
    "nvidia/nemotron-3.5-lightning": {
        "nvidia/nemotron-3.5-lightning:fireworks": {
            provider: "fireworks",
            paidOnly: false,
            // Fireworks Standard https://docs.fireworks.ai/serverless/pricing
            cost: {
                promptTextTokens: perMillion(0.05),
                promptCachedTokens: perMillion(0.01),
                completionTextTokens: perMillion(0.2),
            },
        },
        "nvidia/nemotron-3.5-lightning:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraNemotron,
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-11-09").getTime(),
            cost: {
                // DeepInfra BF16 rates (2026-10-24): $0.06/$0.03/$0.16 per million.
                promptTextTokens: perMillion(0.06),
                promptCachedTokens: perMillion(0.03),
                completionTextTokens: perMillion(0.16),
            },
        },
    },
    "nvidia/nemotron-3.5-super-vl": {
        "nvidia/nemotron-3.5-super-vl:openrouter:together": {
            supportedParameters: CHAT_PARAMETERS.openRouterNemotronSuperVl,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-15").getTime(),
            cost: {
                // OpenRouter Together rates (2026-10-15), including the account's
                // 5.5% credit-purchase fee.
                promptTextTokens: perMillion(0.15) * 1.055,
                promptCachedTokens: perMillion(0.02) * 1.055,
                completionTextTokens: perMillion(0.5) * 1.055,
            },
        },
    },
    "nvidia/nemotron-3-ultra": {
        "nvidia/nemotron-3-ultra:fireworks": {
            provider: "fireworks",
            paidOnly: false,
            // Fireworks Standard https://docs.fireworks.ai/serverless/pricing
            cost: {
                promptTextTokens: perMillion(0.6),
                promptCachedTokens: perMillion(0.12),
                completionTextTokens: perMillion(2.4),
            },
        },
        "nvidia/nemotron-3-ultra:deepinfra": {
            supportedParameters: CHAT_PARAMETERS.deepinfraNemotron,
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-11-09").getTime(),
            // DeepInfra NVFP4 standard-tier rates (2026-10-24).
            cost: {
                promptTextTokens: perMillion(0.5),
                promptCachedTokens: perMillion(0.1),
                // Explicit 5-minute cache writes cost 1.25x input (1-hour: 2x).
                promptCacheWriteTokens: perMillion(0.625),
                completionTextTokens: perMillion(2.2),
            },
        },
    },
    "meta/muse-ember": {
        "meta/muse-ember:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-11-09").getTime(),
            // OpenRouter list rates (2026-11-09) with the 5.5% credit fee applied.
            cost: {
                promptTextTokens: perMillion(0.1) * 1.055,
                promptCachedTokens: perMillion(0.004) * 1.055,
                promptCacheWriteTokens: perMillion(0.125) * 1.055,
                completionTextTokens: perMillion(0.5) * 1.055,
            },
        },
    },
    "meta/muse-ember-1.1": {
        "meta/muse-ember-1.1:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // OpenRouter list rates (2026-12-18) with the 5.5% credit fee
            // applied; callers keep the Vercel quote. Cache writes are free.
            cost: {
                promptTextTokens: perMillion(0.07) * 1.055,
                promptCachedTokens: perMillion(0.002) * 1.055,
                promptCacheWriteTokens: 0,
                completionTextTokens: perMillion(0.35) * 1.055,
            },
        },
    },
    "anthropic/claude-fable-5.2": {
        "anthropic/claude-fable-5.2:aws": {
            provider: "aws",
            paidOnly: true,
            addedDate: new Date("2026-11-09").getTime(),
            // Bedrock global standard rates match direct Anthropic.
        },
    },
    "mistralai/mistral-small-4": {
        "mistralai/mistral-small-4:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptTextTokens: perMillion(0.15) * 1.055,
                promptCachedTokens: perMillion(0.015) * 1.055,
                promptImageTokens: perMillion(0.15) * 1.055,
                completionTextTokens: perMillion(0.6) * 1.055,
            },
        },
    },
    "google/gemini-3-flash-preview": {
        "google/gemini-3-flash-preview:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini3,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(0.5) * 1.055,
                promptCachedTokens: perMillion(0.05) * 1.055,
                promptCacheWriteTokens: perMillion(0.5) * 1.055,
                promptAudioTokens: perMillion(1.0) * 1.055,
                promptImageTokens: perMillion(0.5) * 1.055,
                promptVideoTokens: perMillion(0.5) * 1.055,
                completionTextTokens: perMillion(3.0) * 1.055,
            },
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 1.0 * 1.055,
            }),
        },
    },
    "google/gemini-3.7-flash": {
        "google/gemini-3.7-flash:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini35,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(1.5) * 1.055,
                promptCachedTokens: perMillion(0.15) * 1.055,
                promptCacheWriteTokens: perMillion(1.5) * 1.055,
                promptAudioTokens: perMillion(1.5) * 1.055,
                promptImageTokens: perMillion(1.5) * 1.055,
                promptVideoTokens: perMillion(1.5) * 1.055,
                completionTextTokens: perMillion(7.5) * 1.055,
            },
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 1 * 1.055,
            }),
        },
    },
    "google/gemini-3.8-flash": {
        "google/gemini-3.8-flash:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini35,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(1.5) * 1.055,
                promptCachedTokens: perMillion(0.15) * 1.055,
                promptCacheWriteTokens: perMillion(1.5) * 1.055,
                promptAudioTokens: perMillion(1.5) * 1.055,
                promptImageTokens: perMillion(1.5) * 1.055,
                promptVideoTokens: perMillion(1.5) * 1.055,
                completionTextTokens: perMillion(7.5) * 1.055,
            },
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 1 * 1.055,
            }),
        },
    },
    "google/gemini-4-carbon": {
        "google/gemini-4-carbon:openrouter:ai-studio": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-11-11").getTime(),
            // OpenRouter's posted AI Studio launch rates. Receipt totals also
            // cover rate changes and the tokens used by the Exa tool loop.
            cost: {
                promptTextTokens: perMillion(2) * 1.055,
                promptCachedTokens: perMillion(0.1) * 1.055,
                promptCacheWriteTokens: perMillion(2) * 1.055,
                promptAudioTokens: perMillion(2) * 1.055,
                promptImageTokens: perMillion(2) * 1.055,
                promptVideoTokens: perMillion(2) * 1.055,
                completionTextTokens: perMillion(10) * 1.055,
            },
            billing: {
                ...openRouterGeminiBilling({
                    searchCostPerThousandRequests: 7 * 1.055,
                    storageCostPerMillionTokenHours: 2.25 * 1.055,
                }),
                resolveTotalCost: reportedTextCost(1.055),
            },
        },
    },
    "google/gemini-4-hydrogen": {
        "google/gemini-4-hydrogen:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini35,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-11-12").getTime(),
            // OpenRouter Vertex global standard rates, plus OpenRouter's 5.5% credit fee.
            // Keep the direct Vertex quote; bill actual provider receipts if available.
            cost: {
                promptTextTokens: perMillion(1.5) * 1.055,
                promptCachedTokens: perMillion(0.075) * 1.055,
                promptCacheWriteTokens: perMillion(1.5) * 1.055,
                promptAudioTokens: perMillion(1.5) * 1.055,
                promptImageTokens: perMillion(1.5) * 1.055,
                promptVideoTokens: perMillion(1.5) * 1.055,
                completionTextTokens: perMillion(7.5) * 1.055,
            },
            billing: {
                ...openRouterGeminiBilling({
                    searchCostPerThousandRequests: 14 * 1.055,
                    storageCostPerMillionTokenHours: 1 * 1.055,
                }),
                resolveTotalCost: reportedTextCost(1.055),
            },
        },
    },
    "google/gemini-helium": {
        "google/gemini-helium:google": {
            provider: "google",
            paidOnly: true,
        },
        "google/gemini-helium:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini35,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-12-18").getTime(),
            // Global Vertex rates plus the OpenRouter fee. The receipt includes Exa search.
            cost: {
                promptTextTokens: perMillion(1.5) * 1.055,
                promptCachedTokens: perMillion(0.075) * 1.055,
                promptCacheWriteTokens: perMillion(1.5) * 1.055,
                promptAudioTokens: perMillion(1.5) * 1.055,
                promptImageTokens: perMillion(1.5) * 1.055,
                promptVideoTokens: perMillion(1.5) * 1.055,
                completionTextTokens: perMillion(7.5) * 1.055,
            },
            billing: {
                ...openRouterGeminiBilling({
                    searchCostPerThousandRequests: 7 * 1.055,
                    storageCostPerMillionTokenHours: 1 * 1.055,
                }),
                resolveTotalCost: reportedTextCost(1.055),
            },
        },
    },
    "google/gemini-4-neon": {
        "google/gemini-4-neon:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini35,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-11-18").getTime(),
            // OpenRouter Vertex global standard rates, plus OpenRouter's 5.5% credit fee.
            // Keep the direct Vertex quote; bill actual provider receipts if available.
            cost: {
                promptTextTokens: perMillion(3) * 1.055,
                promptCachedTokens: perMillion(0.15) * 1.055,
                promptCacheWriteTokens: perMillion(3) * 1.055,
                promptAudioTokens: perMillion(3) * 1.055,
                promptImageTokens: perMillion(3) * 1.055,
                promptVideoTokens: perMillion(3) * 1.055,
                completionTextTokens: perMillion(15) * 1.055,
            },
            billing: {
                ...openRouterGeminiBilling({
                    searchCostPerThousandRequests: 14 * 1.055,
                    storageCostPerMillionTokenHours: 1 * 1.055,
                }),
                resolveTotalCost: reportedTextCost(1.055),
            },
        },
    },
    "google/gemini-4-argon": {
        "google/gemini-4-argon:openrouter:ai-studio": {
            supportedParameters: CHAT_PARAMETERS.gemini35AiStudio,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-10-13").getTime(),
            // OpenRouter AI Studio promotional rates verified 2026-10-24,
            // including the 5.5% credit fee. Callers keep the Vertex quote.
            cost: {
                promptTextTokens: perMillion(2) * 1.055,
                promptCachedTokens: perMillion(0.1) * 1.055,
                promptCacheWriteTokens: perMillion(2) * 1.055,
                promptAudioTokens: perMillion(2) * 1.055,
                promptImageTokens: perMillion(2) * 1.055,
                promptVideoTokens: perMillion(2) * 1.055,
                completionTextTokens: perMillion(10) * 1.055,
            },
            // Reported explicit cache writes include five minutes of storage.
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 2.25 * 1.055,
            }),
        },
    },
    "google/gemini-2.5-flash-lite": {
        "google/gemini-2.5-flash-lite:openrouter:ai-studio": {
            supportedParameters: CHAT_PARAMETERS.gemini25,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(0.1) * 1.055,
                promptCachedTokens: perMillion(0.01) * 1.055,
                promptCacheWriteTokens: perMillion(0.1) * 1.055,
                promptAudioTokens: perMillion(0.3) * 1.055,
                promptImageTokens: perMillion(0.1) * 1.055,
                promptVideoTokens: perMillion(0.1) * 1.055,
                completionTextTokens: perMillion(0.4) * 1.055,
            },
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 1.0 * 1.055,
            }),
        },
    },
    "google/gemini-2.5-flash-lite:search": {
        "google/gemini-2.5-flash-lite:search:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(0.1),
                promptCachedTokens: perMillion(0.01),
                promptCacheWriteTokens: perMillion(0.1),
                promptAudioTokens: perMillion(0.3),
                promptImageTokens: perMillion(0.1),
                promptVideoTokens: perMillion(0.1),
                completionTextTokens: perMillion(0.4),
            },
            billing: VERCEL_EXA_SEARCH_BILLING,
        },
    },
    "google/gemini-3.5-flash-lite": {
        "google/gemini-3.5-flash-lite:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini35,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(0.3) * 1.055,
                promptCachedTokens: perMillion(0.03) * 1.055,
                promptCacheWriteTokens: perMillion(0.3) * 1.055,
                promptAudioTokens: perMillion(0.3) * 1.055,
                promptImageTokens: perMillion(0.3) * 1.055,
                promptVideoTokens: perMillion(0.3) * 1.055,
                completionTextTokens: perMillion(2.5) * 1.055,
            },
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 1.0 * 1.055,
            }),
        },
    },
    "google/gemini-3.1-pro-preview": {
        "google/gemini-3.1-pro-preview:openrouter:vertex-global": {
            supportedParameters: CHAT_PARAMETERS.gemini3,
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(2.0) * 1.055,
                promptCachedTokens: perMillion(0.2) * 1.055,
                promptCacheWriteTokens: perMillion(2.0) * 1.055,
                promptAudioTokens: perMillion(2.0) * 1.055,
                promptImageTokens: perMillion(2.0) * 1.055,
                promptVideoTokens: perMillion(2.0) * 1.055,
                completionTextTokens: perMillion(12.0) * 1.055,
            },
            ...defineCostVariants(
                {
                    long_context: {
                        promptTextTokens: perMillion(4.0) * 1.055,
                        promptCachedTokens: perMillion(0.4) * 1.055,
                        promptCacheWriteTokens: perMillion(4.0) * 1.055,
                        promptAudioTokens: perMillion(4.0) * 1.055,
                        promptImageTokens: perMillion(4.0) * 1.055,
                        promptVideoTokens: perMillion(4.0) * 1.055,
                        completionTextTokens: perMillion(18.0) * 1.055,
                    },
                },
                longContextAtLeast(200_000),
                {
                    long_context: {
                        label: "Long context (200K+)",
                        description:
                            "At least 200,000 prompt tokens; text, cached, cache-write, image, audio, video, and output rates increase.",
                    },
                },
                "<200K context",
            ),
            billing: openRouterGeminiBilling({
                searchCostPerThousandRequests: 14 * 1.055,
                storageCostPerMillionTokenHours: 4.5 * 1.055,
            }),
        },
    },
    "qwen/qwen3-vl-30b-a3b-instruct": {
        "qwen/qwen3-vl-30b-a3b-instruct:openrouter:deepinfra": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.15) * 1.055,
                completionTextTokens: perMillion(0.6) * 1.055,
            },
        },
    },
    "z-ai/glm-5.4": {
        "z-ai/glm-5.4:openrouter:primeintellect": {
            supportedParameters: CHAT_PARAMETERS.openRouterGlm54,
            provider: "openrouter",
            paidOnly: true,
            maxCompletionTokens: 131072,
            cost: {
                promptTextTokens: perMillion(1.2) * 1.055,
                promptCachedTokens: perMillion(0.22) * 1.055,
                completionTextTokens: perMillion(4) * 1.055,
            },
            billing: { resolveTotalCost: reportedTextCost(1.055) },
        },
    },
    "z-ai/glm-5.3": {
        // Fireworks on Azure Foundry, Global Standard rates checked 2026-12-09.
        "z-ai/glm-5.3:azure:fireworks": {
            provider: "azure",
            paidOnly: false,
            addedDate: new Date("2026-12-09").getTime(),
            cost: {
                promptTextTokens: perMillion(1.75),
                promptCachedTokens: perMillion(0.325),
                completionTextTokens: perMillion(5.5),
            },
        },
    },
    "z-ai/glm-5.3-flash": {
        // Fireworks on Azure Foundry, East US Global meters (2026-12-09).
        "z-ai/glm-5.3-flash:azure:fireworks": {
            provider: "azure",
            paidOnly: false,
            addedDate: new Date("2026-12-09").getTime(),
            cost: {
                promptTextTokens: perMillion(0.188),
                promptCachedTokens: perMillion(0.038),
                promptImageTokens: perMillion(0.188),
                completionTextTokens: perMillion(0.625),
            },
        },
    },
    "moonshotai/kimi-k2.7-code": {
        "moonshotai/kimi-k2.7-code:openrouter:coreweave-int4": {
            supportedParameters: CHAT_PARAMETERS.openRouterKimiCoreWeave,
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-04").getTime(),
            cost: {
                // OpenRouter CoreWeave int4 rates, including the 5.5% credit fee.
                promptTextTokens: perMillion(0.6) * 1.055,
                promptCachedTokens: perMillion(0.12) * 1.055,
                promptCacheWriteTokens: perMillion(0.6) * 1.055,
                promptImageTokens: perMillion(0.6) * 1.055,
                completionTextTokens: perMillion(3) * 1.055,
            },
        },
    },
    "deepseek/deepseek-v4-pro": {
        "deepseek/deepseek-v4-pro:vercel:alibaba": {
            provider: "vercel",
            paidOnly: true,
            // Vercel's Alibaba peak rates (00:00–14:00 UTC, 2026-12-23), half
            // that off-peak. Recorded cost uses the receipt.
            cost: {
                promptTextTokens: perMillion(1.32),
                promptCachedTokens: perMillion(0.132),
                completionTextTokens: perMillion(3.96),
            },
            billing: { resolveTotalCost: reportedTextCost(1, "vercel") },
        },
    },
    "z-ai/glm-5.3-flashx": {
        // Same Z.ai host; covers Vercel failures, not Z.ai outages.
        "z-ai/glm-5.3-flashx:openrouter:z-ai-fp8": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-24").getTime(),
            // The same rates plus OpenRouter's 5.5% credit fee.
            cost: {
                promptTextTokens: perMillion(0.37) * 1.055,
                promptCachedTokens: perMillion(0.075) * 1.055,
                completionTextTokens: perMillion(1.25) * 1.055,
            },
        },
    },
    "z-ai/glm-5.2": {
        "z-ai/glm-5.2:openrouter:z-ai-fp8": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(1.4) * 1.055,
                promptCachedTokens: perMillion(0.26) * 1.055,
                completionTextTokens: perMillion(4.4) * 1.055,
            },
            billing: {
                resolveTotalCost: reportedTextCost(1.055),
                priceFromUsage: true,
            },
        },
    },
} as const satisfies FallbackMap;
