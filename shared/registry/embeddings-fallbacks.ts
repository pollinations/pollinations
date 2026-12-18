import type { FallbackMap } from "./merge-fallbacks";
import { perMillion } from "./price-helpers";

export const EMBEDDING_FALLBACKS = {
    "openai/text-embedding-3-small": {
        "openai/text-embedding-3-small:openai": {
            provider: "openai",
            priceMultiplier: 1,
            cost: { promptTextTokens: perMillion(0.02) },
        },
    },
    "qwen/qwen3-embedding-8b": {
        "qwen/qwen3-embedding-8b:fireworks": {
            provider: "fireworks",
            cost: { promptTextTokens: perMillion(0.1) },
        },
    },
    "openai/text-embedding-3-large": {
        "openai/text-embedding-3-large:openai": {
            provider: "openai",
            priceMultiplier: 1,
            cost: { promptTextTokens: perMillion(0.13) },
        },
    },
    "cohere/embed-v4.0": {
        "cohere/embed-v4.0:aws": {
            provider: "aws",
            priceMultiplier: 1,
            cost: {
                promptTextTokens: perMillion(0.12),
                promptImageTokens: perMillion(0.12),
            },
        },
    },
    // Vercel serves text only at Cohere list rates with no fee; images go on to
    // OpenRouter. OpenRouter costs include its 5.5% credit fee, which
    // Pollinations absorbs: callers keep the Azure price. Verified 2026-12-18.
    "cohere/embed-v5.0-fast": {
        "cohere/embed-v5.0-fast:vercel": { provider: "vercel" },
        "cohere/embed-v5.0-fast:openrouter": {
            provider: "openrouter",
            cost: {
                promptTextTokens: perMillion(0.08) * 1.055,
                promptImageTokens: perMillion(0.4) * 1.055,
            },
            billing: {
                priceFromUsage: {
                    promptTextTokens: perMillion(0.06),
                    promptImageTokens: perMillion(0.3),
                },
            },
        },
    },
    "cohere/embed-v5.0-pro": {
        "cohere/embed-v5.0-pro:vercel": { provider: "vercel" },
        "cohere/embed-v5.0-pro:openrouter": {
            provider: "openrouter",
            cost: {
                promptTextTokens: perMillion(0.12) * 1.055,
                promptImageTokens: perMillion(0.4) * 1.055,
            },
            billing: {
                priceFromUsage: {
                    promptTextTokens: perMillion(0.09),
                    promptImageTokens: perMillion(0.3),
                },
            },
        },
    },
} as const satisfies FallbackMap;
