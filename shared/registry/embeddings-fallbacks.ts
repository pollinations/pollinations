import type { FallbackMap } from "./merge-fallbacks";
import { perMillion } from "./price-helpers";

const PROVIDER_FAILURE_STATUSES = [
    401, 402, 403, 404, 408, 429, 500, 502, 503, 504,
];

export const EMBEDDING_FALLBACKS = {
    "openai/text-embedding-3-small": {
        "openai/text-embedding-3-small:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            cost: { promptTextTokens: perMillion(0.02) },
        },
    },
    "qwen/qwen3-embedding-8b": {
        "qwen/qwen3-embedding-8b:fireworks": {
            provider: "fireworks",
            paidOnly: true,
            cost: { promptTextTokens: perMillion(0.1) },
        },
    },
    "openai/text-embedding-3-large": {
        "openai/text-embedding-3-large:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
            cost: { promptTextTokens: perMillion(0.13) },
        },
    },
    "cohere/embed-v4.0": {
        "cohere/embed-v4.0:aws": {
            provider: "aws",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.12),
                promptImageTokens: perMillion(0.12),
            },
        },
    },
    // Vercel serves text only at Cohere list rates with no fee; image requests
    // skip it and go on to OpenRouter. OpenRouter costs include its 5.5% credit fee, which
    // Pollinations absorbs: billing quotes the Azure primary. Verified 2026-12-18.
    // OpenRouter ignores truncate: "NONE" and cuts input at 128K tokens, so it
    // runs only after a provider failure, never after another route's 400.
    "cohere/embed-v5.0-fast": {
        "cohere/embed-v5.0-fast:vercel": {
            provider: "vercel",
            paidOnly: true,
            inputModalities: ["text"],
        },
        "cohere/embed-v5.0-fast:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            fallbackOnStatuses: PROVIDER_FAILURE_STATUSES,
            cost: {
                promptTextTokens: perMillion(0.08) * 1.055,
                promptImageTokens: perMillion(0.4) * 1.055,
            },
        },
    },
    "cohere/embed-v5.0-pro": {
        "cohere/embed-v5.0-pro:vercel": {
            provider: "vercel",
            paidOnly: true,
            inputModalities: ["text"],
        },
        "cohere/embed-v5.0-pro:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            fallbackOnStatuses: PROVIDER_FAILURE_STATUSES,
            cost: {
                promptTextTokens: perMillion(0.12) * 1.055,
                promptImageTokens: perMillion(0.4) * 1.055,
            },
        },
    },
} as const satisfies FallbackMap;
