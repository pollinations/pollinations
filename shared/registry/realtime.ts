import { mergeFallbacks } from "./merge-fallbacks";
import { perMillion } from "./price-helpers";
import {
    ELEVEN_REALTIME_BILLING,
    OPENAI_REALTIME_2_1_MINI_CACHE_BILLING,
    OPENAI_REALTIME_CACHE_BILLING,
} from "./realtime-billing";
import type { ModelDefinition } from "./registry";

export const DEFAULT_REALTIME_MODEL = "openai/gpt-realtime-2.1" as const;
export type RealtimeModelName = keyof typeof REALTIME_SERVICES;

const OPENAI_REALTIME_BASE = {
    aliases: [],
    provider: "azure",
    publisher: "OpenAI",
    category: "realtime",
    priceMultiplier: 0.75,
    inputModalities: ["text", "audio", "image"],
    outputModalities: ["text", "audio"],
    tools: true,
    reasoning: true,
} satisfies Partial<ModelDefinition>;

const OPENAI_REALTIME_COST = {
    promptTextTokens: 0.000004,
    promptCachedTokens: 0.0000004,
    promptAudioTokens: 0.000032,
    promptImageTokens: 0.000005,
    completionTextTokens: 0.000024,
    completionAudioTokens: 0.000064,
} satisfies ModelDefinition["cost"];

const ELEVEN_REALTIME_BASE = {
    aliases: [],
    provider: "elevenlabs",
    publisher: "ElevenLabs",
    category: "realtime",
    addedDate: new Date("2026-12-28").getTime(),
    paidOnly: true,
    priceMultiplier: 1,
    billing: ELEVEN_REALTIME_BILLING,
    inputModalities: ["text", "audio"],
    outputModalities: ["text", "audio"],
    tools: true,
    voices: [
        "default",
        "brian",
        "chris",
        "george",
        "jessica",
        "liam",
        "lily",
        "matilda",
        "michael",
        "sarah",
        "will",
    ],
    supportedEndpoints: ["/realtime", "/v1/realtime"],
} satisfies Partial<ModelDefinition>;

// https://elevenlabs.io/pricing/api: $0.08 per connected minute, silence
// included, plus tokens. Cache rates come from ElevenLabs' session records.
const ELEVEN_REALTIME_CONNECTED_SECOND = 0.08 / 60;

const REALTIME_BASE_SERVICES = {
    "google/gemini-3.8-live": {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "realtime",
        addedDate: new Date("2026-11-20").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(0.75),
            promptAudioTokens: perMillion(3),
            promptImageTokens: perMillion(1),
            promptVideoTokens: perMillion(1),
            completionTextTokens: perMillion(4.5),
            completionAudioTokens: perMillion(12),
        },
        title: "Gemini 3.8 Live",
        description:
            "Talk in real time, share camera frames, and call tools during the conversation.",
        inputModalities: ["text", "audio", "image"],
        outputModalities: ["audio"],
        tools: true,
        contextLength: 131072,
        supportedEndpoints: ["/realtime", "/v1/realtime"],
    },
    "google/gemini-3.5-transcribe-live": {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "realtime",
        addedDate: new Date("2026-11-20").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptAudioTokens: perMillion(3.5),
            completionTextTokens: perMillion(21),
        },
        title: "Gemini 3.5 Transcribe Live",
        description:
            "Stream speech to receive interim captions and a verbatim transcript for each committed utterance.",
        inputModalities: ["audio"],
        outputModalities: ["text"],
        supportedEndpoints: ["/realtime", "/v1/realtime"],
    },
    [DEFAULT_REALTIME_MODEL]: {
        ...OPENAI_REALTIME_BASE,
        aliases: ["gpt-realtime-2.1", "gpt-realtime-2"],
        addedDate: new Date("2026-07-16").getTime(),
        // Azure retirement schedule; the model catalog says 2027-07-31.
        // Provider retires this route on 2027-06-25.
        cost: OPENAI_REALTIME_COST,
        billing: OPENAI_REALTIME_CACHE_BILLING,
        title: "GPT Realtime 2.1",
        description:
            "Have a live voice conversation and show the model images as you talk.",
        contextLength: 32000,
        paidOnly: false,
    },
    "openai/gpt-realtime-2.1-mini": {
        ...OPENAI_REALTIME_BASE,
        aliases: ["gpt-realtime-2.1-mini"],
        addedDate: new Date("2026-07-26").getTime(),
        // Azure retirement schedule; the model catalog says 2027-07-31.
        // Provider retires this route on 2027-06-25.
        paidOnly: false,
        cost: {
            promptTextTokens: 0.0000006,
            promptCachedTokens: 0.00000006,
            promptAudioTokens: 0.00001,
            promptImageTokens: 0.0000008,
            completionTextTokens: 0.0000024,
            completionAudioTokens: 0.00002,
        },
        billing: OPENAI_REALTIME_2_1_MINI_CACHE_BILLING,
        title: "GPT Realtime 2.1 Mini",
        description:
            "Build a lower-cost voice assistant that can call tools during a live conversation.",
        contextLength: 128000,
        voices: [
            "alloy",
            "ash",
            "ballad",
            "coral",
            "echo",
            "sage",
            "shimmer",
            "verse",
            "marin",
            "cedar",
        ],
    },
    "elevenlabs/eleven-realtime-v1-mini": {
        ...ELEVEN_REALTIME_BASE,
        cost: {
            promptTextTokens: perMillion(0.2),
            promptCachedTokens: perMillion(0.02),
            promptCacheWriteTokens: perMillion(0.2),
            promptAudioSeconds: ELEVEN_REALTIME_CONNECTED_SECOND,
            completionTextTokens: perMillion(6),
        },
        title: "Eleven Realtime v1 Mini",
        description:
            "Hold a natural voice conversation with fast replies, interruptions, and tool calls.",
    },
    "elevenlabs/eleven-realtime-v1-max": {
        ...ELEVEN_REALTIME_BASE,
        reasoning: true,
        cost: {
            promptTextTokens: perMillion(1.8),
            promptCachedTokens: perMillion(0.18),
            promptCacheWriteTokens: perMillion(1.8),
            promptAudioSeconds: ELEVEN_REALTIME_CONNECTED_SECOND,
            completionTextTokens: perMillion(9),
        },
        title: "Eleven Realtime v1 Max",
        description:
            "Build voice agents that reason through complex instructions and multi-step tool use.",
    },
    "elevenlabs/scribe-v3-live": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "realtime",
        addedDate: new Date("2026-11-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // https://elevenlabs.io/pricing/api — base transcription, no paid extras.
        cost: { promptAudioSeconds: 0.22 / 3600 },
        title: "Scribe v3 Live",
        description:
            "Caption multilingual speech as it happens, with interim text that updates as the speaker continues.",
        inputModalities: ["audio"],
        outputModalities: ["text"],
        supportedEndpoints: ["/realtime", "/v1/realtime"],
    },
    "elevenlabs/scribe-v2-realtime": {
        aliases: ["scribe-realtime"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "realtime",
        addedDate: new Date("2026-08-13").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Scale API plan: $0.22 per streamed audio hour (2026-11-10).
            promptAudioSeconds: 0.22 / 3600,
        },
        title: "Scribe v2 Realtime",
        description:
            "Display live captions in over 90 languages as the speaker talks.",
        inputModalities: ["audio"],
        outputModalities: ["text"],
        supportedEndpoints: ["/realtime", "/v1/realtime"],
    },
    "openai/gpt-live-1.2": {
        aliases: ["gpt-live-1.2"],
        provider: "azure",
        publisher: "OpenAI",
        category: "realtime",
        addedDate: new Date("2026-12-18").getTime(),
        paidOnly: true,
        priceMultiplier: 0.75,
        cost: {
            // OpenAI list price: $0.05 per session minute, metered per second
            // (2026-12-18). Video ($0.07) needs WebRTC, which this proxy lacks.
            promptAudioSeconds: 0.05 / 60,
        },
        title: "GPT Live 1.2",
        description:
            "Hold a natural voice conversation while your own backend handles the harder work.",
        inputModalities: ["audio"],
        outputModalities: ["text", "audio"],
        contextLength: 128000,
        supportedEndpoints: ["/realtime", "/v1/realtime"],
    },
    "openai/gpt-live-transcribe": {
        aliases: ["gpt-live-transcribe"],
        provider: "azure",
        publisher: "OpenAI",
        category: "realtime",
        addedDate: new Date("2026-08-19").getTime(),
        // Provider retires this route on 2028-02-01.
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: {
            // Provisional OpenAI list price: $0.017 per streamed input minute.
            // Azure's exact meter was not yet visible when this route launched.
            promptAudioSeconds: 0.017 / 60,
        },
        title: "GPT Live Transcribe",
        description:
            "Turn incoming speech into a live transcript with little delay.",
        inputModalities: ["audio"],
        outputModalities: ["text"],
        supportedEndpoints: ["/realtime", "/v1/realtime"],
    },
} satisfies Record<string, ModelDefinition>;

export const REALTIME_SERVICES = mergeFallbacks(REALTIME_BASE_SERVICES, {
    [DEFAULT_REALTIME_MODEL]: {
        "openai/gpt-realtime-2.1:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-realtime-2.1-mini": {
        "openai/gpt-realtime-2.1-mini:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "openai/gpt-live-1.2": {
        "openai/gpt-live-1.2:openai": {
            provider: "openai",
            priceMultiplier: 1,
        },
    },
    "openai/gpt-live-transcribe": {
        "openai/gpt-live-transcribe:openai": {
            provider: "openai",
            paidOnly: true,
            priceMultiplier: 1,
        },
    },
    "google/gemini-3.5-transcribe-live": {
        "google/gemini-3.5-transcribe-live:google:us": {
            provider: "google",
            paidOnly: true,
        },
    },
    "google/gemini-3.8-live": {
        "google/gemini-3.8-live:google:us": {
            provider: "google",
            paidOnly: true,
        },
    },
});

export const REALTIME_MODEL_NAMES = Object.keys(
    REALTIME_BASE_SERVICES,
) as RealtimeModelName[];
