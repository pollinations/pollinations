import type { FallbackMap } from "./merge-fallbacks";

export const AUDIO_FALLBACKS = {
    "zyphra/zonos3-mini": {
        "zyphra/zonos3-mini:vast": { provider: "vast", paidOnly: true },
    },
    // OpenAI retires both direct TTS-1 routes on 2027-01-06.
    "openai/tts-1": {
        "openai/tts-1:openai": { provider: "openai", paidOnly: true },
    },
    "openai/tts-1-hd": {
        "openai/tts-1-hd:openai": {
            provider: "openai",
            paidOnly: true,
            cost: { completionAudioTokens: 30 / 1_000_000 },
        },
    },
    "openai/gpt-transcribe": {
        "openai/gpt-transcribe:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "elevenlabs/eleven-text-to-sound-v2": {
        "elevenlabs/eleven-text-to-sound-v2:fal": {
            provider: "fal",
            paidOnly: true,
            cost: { completionAudioSeconds: 0.002 },
            fallbackOnStatuses: [429],
        },
    },
    "elevenlabs/eleven-text-to-sound-v3": {
        "elevenlabs/eleven-text-to-sound-v3:fal": {
            provider: "fal",
            paidOnly: true,
            cost: { completionAudioSeconds: 0.002 },
        },
    },
    "microsoft/mai-transcribe-2": {
        "microsoft/mai-transcribe-2:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: { promptAudioSeconds: 0.1 / 3600 },
        },
    },
    "microsoft/mai-transcribe-2.5": {
        "microsoft/mai-transcribe-2.5:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: { promptAudioSeconds: 0.1 / 3600 },
        },
    },
    "microsoft/mai-voice-2.1": {
        "microsoft/mai-voice-2.1:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: { completionAudioTokens: 22 / 1_000_000 },
        },
    },
    "microsoft/mai-voice-2.1-flash": {
        "microsoft/mai-voice-2.1-flash:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: { completionAudioTokens: 15 / 1_000_000 },
        },
    },
    "google/gemini-3.5-transcribe": {
        "google/gemini-3.5-transcribe:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                // Callers retain Vertex pricing; Pollinations absorbs this fee.
                promptAudioTokens: (2 / 1_000_000) * 1.055,
                completionTextTokens: (12 / 1_000_000) * 1.055,
            },
        },
    },
    "google/lyria-3.5": {
        "google/lyria-3.5:fal": {
            provider: "fal",
            paidOnly: true,
            addedDate: new Date("2026-09-26").getTime(),
            cost: {
                // fal bills per generation; callers retain Google's $0.08 quote.
                completionAudioTokens: 0.1,
            },
        },
    },
    "google/gemini-3.8-flash-tts": {
        "google/gemini-3.8-flash-tts:openrouter:ai-studio": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: (0.5 / 1_000_000) * 1.055,
                completionAudioTokens: (9 / 1_000_000) * 1.055,
            },
        },
    },
    "google/gemini-3.8-flash-lite-tts": {
        "google/gemini-3.8-flash-lite-tts:openrouter:ai-studio": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: (0.5 / 1_000_000) * 1.055,
                completionAudioTokens: (6 / 1_000_000) * 1.055,
            },
        },
    },
    "openai/whisper-large-v3": {
        "openai/whisper-large-v3:deepinfra": {
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                // DeepInfra model metadata: $0.0000075/input second ($0.027/hour).
                promptAudioSeconds: 0.027 / 3600,
            },
        },
    },
} as const satisfies FallbackMap;
