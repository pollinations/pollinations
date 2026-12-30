import {
    defineCostVariants,
    longContextAbove,
    longContextAtLeast,
    totalPromptTokens,
} from "./cost-variants";
import {
    GEMINI_3_SEARCH_BILLING,
    openRouterGeminiBilling,
    reportedTextCost,
    withVertexCacheStorage,
} from "./gemini-billing";
import { reportedInferencePortCost } from "./inferenceport-billing";
import { mergeFallbacks } from "./merge-fallbacks";
import { PERPLEXITY_WEB_SEARCH_BILLING } from "./perplexity-billing";
import { jev116InputTokenCost, perMillion } from "./price-helpers";
import type { ModelDefinition } from "./registry";
import { TEXT_FALLBACKS } from "./text-fallbacks";
import { CHAT_PARAMETERS } from "./text-parameters";

// Voices available for openai-audio model - exported for schema validation
export const AUDIO_VOICES = [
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
    "amuch",
    "dan",
] as const;

export const DEFAULT_TEXT_MODEL = "openai/gpt-5.4-nano" as const;
export type TextModelName = keyof typeof TEXT_SERVICES;

const TEXT_BASE_SERVICES = {
    "openai/gpt-5.4-nano": {
        supportedParameters: CHAT_PARAMETERS.azureGpt,
        aliases: ["gpt-5.4-nano", "openai"],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        // Provider retires this route on 2027-09-21.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.2),
            promptCachedTokens: perMillion(0.02),
            completionTextTokens: perMillion(1.25),
        },
        title: "GPT-5.4 Nano",
        description:
            "Get quick, low-cost answers to everyday questions about text or images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // Azure OpenAI vision limit: 10 images/chat request (provider cap).
        tools: true,
        reasoning: true,
        contextLength: 400000,
        isSpecialized: false,
    },
    "openai/gpt-5-nano": {
        supportedParameters: CHAT_PARAMETERS.azureGpt,
        aliases: ["gpt-5-nano", "gpt-5-nano-2025-08-07", "openai-fast"],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        // Provider retires this route on 2027-02-09.
        priceMultiplier: 0.75,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.05),
            promptCachedTokens: perMillion(0.005),
            completionTextTokens: perMillion(0.4),
        },
        title: "GPT-5 Nano",
        description:
            "Label messages or extract names quickly and at low cost for simple, high-volume tasks.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // Azure OpenAI vision limit: 10 images/chat request (provider cap).
        tools: true,
        reasoning: true,
        contextLength: 400000,
        isSpecialized: false,
    },
    "openai/gpt-oss-20b": {
        supportedParameters: CHAT_PARAMETERS.deepinfraGptOss,
        aliases: ["gpt-oss-20b", "ovh-reasoning", "gpt-oss"],
        provider: "deepinfra",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-07-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.03),
            promptCachedTokens: perMillion(0.015),
            completionTextTokens: perMillion(0.14),
        },
        title: "GPT-OSS 20B",
        description:
            "Work through written logic problems with a compact model whose weights are publicly available.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 131072,
        isSpecialized: false,
    },
    "openai/gpt-4o-mini": {
        supportedParameters: CHAT_PARAMETERS.openRouterGpt4oMini,
        aliases: [],
        provider: "openai",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-09-12").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenAI Standard rates (2026-10-24). Image inputs are included
            // in promptTextTokens by the provider.
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.075),
            completionTextTokens: perMillion(0.6),
        },
        title: "GPT-4o Mini",
        description:
            "Summarize a message, describe a photo, or ask follow-up questions about either.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // OpenAI vision limit: 10 images/chat request (provider cap).
        tools: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "openai/gpt-5.3-codex": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-09-22").getTime(),
        // Provider retires this route on 2027-08-24.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(1.75),
            promptCachedTokens: perMillion(0.175),
            // Azure exposes cache writes as an input-token subtype and has no
            // separate Global Standard write meter for this checkpoint.
            promptCacheWriteTokens: perMillion(1.75),
            completionTextTokens: perMillion(14),
        },
        title: "GPT-5.3 Codex",
        description:
            "Trace a bug through a codebase and plan a fix across multiple files.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxCompletionTokens: 128000,
        tools: true,
        reasoning: true,
        contextLength: 400000,
        isSpecialized: true,
    },
    "openai/gpt-5.4": {
        supportedParameters: CHAT_PARAMETERS.azureGpt54,
        aliases: [
            "gpt-5.4-reasoning",
            "gpt-5.2",
            "gpt-5.2-reasoning",
            "gpt-5.4",
        ],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        // Provider retires this route on 2027-09-02.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(2.5),
            promptCachedTokens: perMillion(0.25),
            completionTextTokens: perMillion(15.0),
        },
        // Azure meters GPT-5.4 as separate "<272k" / ">272k context length"
        // SKUs — the whole request bills at one tier (2x input & cached,
        // 1.5x output). Verified against azure.microsoft.com/pricing and the
        // Retail Prices API ("5.4 longco *" meters), 2026-07-22.
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(5.0),
                    promptCachedTokens: perMillion(0.5),
                    completionTextTokens: perMillion(22.5),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the whole request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-5.4",
        description:
            "Weigh evidence from long documents and images to work through difficult questions.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // Azure OpenAI vision limit: 10 images/chat request (provider cap).
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-5.4-mini": {
        supportedParameters: CHAT_PARAMETERS.azureGptMini,
        aliases: ["gpt-5-mini", "openai-mini", "gpt-5.4-mini"],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-05-15").getTime(),
        // Provider retires this route on 2027-09-21.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.75),
            promptCachedTokens: perMillion(0.075),
            completionTextTokens: perMillion(4.5),
        },
        title: "GPT-5.4 Mini",
        description:
            "Get a quick explanation of a passage or image, with tool calls when needed.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // Azure OpenAI vision limit: 10 images/chat request (provider cap).
        tools: true,
        reasoning: true,
        contextLength: 400000,
        isSpecialized: false,
    },
    "openai/gpt-5.5": {
        supportedParameters: CHAT_PARAMETERS.azureGpt,
        aliases: [
            "gpt-5.5",
            "gpt-5.5-reasoning",
            "openai-reasoning",
            "openai-large",
        ],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-05-02").getTime(),
        // Provider retires this route on 2027-10-26.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(5.0),
            promptCachedTokens: perMillion(0.5),
            completionTextTokens: perMillion(30.0),
        },
        // GPT-5.5 documents strict >272K whole-request repricing; Azure's
        // LongCo global meters are $10/$1/$45 per M.
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(10.0),
                    promptCachedTokens: perMillion(1.0),
                    completionTextTokens: perMillion(45.0),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the whole request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-5.5",
        description:
            "Break a complex question into steps and work through them before reaching an answer.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // Azure OpenAI vision limit: 10 images/chat request (provider cap).
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-5.6-sol": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: ["chatgpt-sol", "chatgpt-5.6-sol", "gpt-5.6-sol"],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-07-10").getTime(),
        // Provider retires this route on 2028-01-11.
        priceMultiplier: 0.75,
        paidOnly: false,
        // Azure Global Standard rates (retail prices API and billed meters,
        // 2026-10-12).
        cost: {
            promptTextTokens: perMillion(4.0),
            promptCachedTokens: perMillion(0.4),
            promptCacheWriteTokens: perMillion(5.0),
            completionTextTokens: perMillion(20.0),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(8.0),
                    promptCachedTokens: perMillion(0.8),
                    promptCacheWriteTokens: perMillion(10.0),
                    completionTextTokens: perMillion(30.0),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-5.6 Sol",
        description:
            "Use frontier reasoning to connect evidence across long documents and images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6.1-terra": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-10-26").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        // Azure list rates (2026-10-26), as published in the Azure pricing view.
        // Above 272K prompt tokens the higher rates apply to the full request.
        cost: {
            promptTextTokens: perMillion(1),
            promptCachedTokens: perMillion(0.05),
            promptCacheWriteTokens: perMillion(1.25),
            completionTextTokens: perMillion(5),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(2),
                    promptCachedTokens: perMillion(0.1),
                    promptCacheWriteTokens: perMillion(2.5),
                    completionTextTokens: perMillion(7.5),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    key: "context",
                    label: "Context",
                    unit: "tokens",
                    values: {
                        "": "≤272K",
                        long_context: ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6.1 Terra",
        description:
            "Interpret screenshots quickly and use visual reasoning to plan computer tasks.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-5.6-terra": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: ["chatgpt-terra", "chatgpt-5.6-terra", "gpt-5.6-terra"],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-07-10").getTime(),
        // Provider retires this route on 2028-01-11.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(2.0),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(2.5),
            completionTextTokens: perMillion(12.0),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(4.0),
                    promptCachedTokens: perMillion(0.4),
                    promptCacheWriteTokens: perMillion(5.0),
                    completionTextTokens: perMillion(18.0),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-5.6 Terra",
        description:
            "Balance reasoning depth and speed when analyzing text and images together.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-5.6-luna": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: ["chatgpt-luna", "chatgpt-5.6-luna", "gpt-5.6-luna"],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-07-10").getTime(),
        // Provider retires this route on 2028-01-11.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.2),
            promptCachedTokens: perMillion(0.02),
            promptCacheWriteTokens: perMillion(0.25),
            completionTextTokens: perMillion(1.2),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(0.4),
                    promptCachedTokens: perMillion(0.04),
                    promptCacheWriteTokens: perMillion(0.5),
                    completionTextTokens: perMillion(1.8),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-5.6 Luna",
        description:
            "Classify screenshots or extract details from images quickly and at low cost.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6-astra": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-09-04").getTime(),
        // Provider retires this route on 2028-01-11.
        priceMultiplier: 0.75,
        billMediaInputAsText: true,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(10.0),
            promptCachedTokens: perMillion(1.0),
            promptCacheWriteTokens: perMillion(12.5),
            completionTextTokens: perMillion(50.0),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(20.0),
                    promptCachedTokens: perMillion(2.0),
                    promptCacheWriteTokens: perMillion(25.0),
                    completionTextTokens: perMillion(75.0),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6 Astra",
        description:
            "Use frontier reasoning to debug complex code and work through visual tasks with tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6-sol": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-09-22").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: {
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(2.5),
            promptImageTokens: perMillion(2),
            completionTextTokens: perMillion(10),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(4),
                    promptCachedTokens: perMillion(0.4),
                    promptCacheWriteTokens: perMillion(5),
                    promptImageTokens: perMillion(4),
                    completionTextTokens: perMillion(15),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6 Sol",
        description:
            "Balance reasoning depth and efficiency for complex coding tasks that need several tool calls.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 50, // Azure rejects more: "Exceeded maximum number of images (50)".
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6.3-astra": {
        outputTokenFloor: 16,
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-12-11").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        billMediaInputAsText: true,
        cost: {
            promptTextTokens: perMillion(8),
            promptCachedTokens: perMillion(0.4),
            promptCacheWriteTokens: perMillion(10),
            completionTextTokens: perMillion(40),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(16),
                    promptCachedTokens: perMillion(0.8),
                    promptCacheWriteTokens: perMillion(20),
                    completionTextTokens: perMillion(60),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6.3 Astra",
        description:
            "Solve long-running reasoning tasks with image inputs and tool calls.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        // Azure rejects more: "Exceeded maximum number of images (50)".
        maxReferenceImages: 50,
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6.2-astra": {
        outputTokenFloor: 16,
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-11-17").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        billMediaInputAsText: true,
        cost: {
            promptTextTokens: perMillion(8),
            promptCachedTokens: perMillion(0.4),
            promptCacheWriteTokens: perMillion(10),
            completionTextTokens: perMillion(40),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(16),
                    promptCachedTokens: perMillion(0.8),
                    promptCacheWriteTokens: perMillion(20),
                    completionTextTokens: perMillion(60),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6.2 Astra",
        description:
            "Use frontier reasoning for demanding work that takes many rounds of analysis and tool use.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6.2-sol": {
        outputTokenFloor: 16,
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-11-17").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        billMediaInputAsText: true,
        cost: {
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.1),
            promptCacheWriteTokens: perMillion(2.5),
            promptImageTokens: perMillion(2),
            completionTextTokens: perMillion(10),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(4),
                    promptCachedTokens: perMillion(0.2),
                    promptCacheWriteTokens: perMillion(5),
                    promptImageTokens: perMillion(4),
                    completionTextTokens: perMillion(15),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6.2 Sol",
        description:
            "Write and debug code efficiently, using tools as the work progresses.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 50, // Azure rejects more: "Exceeded maximum number of images (50)".
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6.1-sol": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-09-30").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        // OpenAI list rates; Azure has not published GPT-6.1 Sol rates yet.
        cost: {
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.1),
            promptCacheWriteTokens: perMillion(2.5),
            promptImageTokens: perMillion(2),
            completionTextTokens: perMillion(10),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(4),
                    promptCachedTokens: perMillion(0.2),
                    promptCacheWriteTokens: perMillion(5),
                    promptImageTokens: perMillion(4),
                    completionTextTokens: perMillion(15),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6.1 Sol",
        description:
            "Get faster responses on demanding coding and tool tasks with reasoning close to the Astra tier.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 50, // Azure rejects more: "Exceeded maximum number of images (50)".
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "openai/gpt-6-luna": {
        supportedParameters: CHAT_PARAMETERS.azureResponses,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-09-22").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: {
            promptTextTokens: perMillion(0.1),
            promptCachedTokens: perMillion(0.01),
            promptCacheWriteTokens: perMillion(0.125),
            promptImageTokens: perMillion(0.1),
            completionTextTokens: perMillion(0.5),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(0.2),
                    promptCachedTokens: perMillion(0.02),
                    promptCacheWriteTokens: perMillion(0.25),
                    promptImageTokens: perMillion(0.2),
                    completionTextTokens: perMillion(0.75),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the full request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "GPT-6 Luna",
        description:
            "Handle focused, high-volume tasks efficiently, such as extracting details from messages and images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 50, // Azure rejects more: "Exceeded maximum number of images (50)".
        tools: true,
        reasoning: true,
        contextLength: 1050000,
        isSpecialized: false,
    },
    "inception/mercury-2": {
        supportedParameters: CHAT_PARAMETERS.mercury,
        aliases: ["mercury-2", "inception", "inception-mercury", "mercury"],
        provider: "inception",
        publisher: "Inception",
        category: "text",
        addedDate: new Date("2026-06-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(0.25),
            promptCachedTokens: perMillion(0.025),
            completionTextTokens: perMillion(0.75),
        },
        title: "Mercury 2",
        description:
            "Get short text replies quickly enough for an interactive app.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "inception/mercury-3": {
        supportedParameters: CHAT_PARAMETERS.mercury3,
        aliases: [],
        provider: "inception",
        publisher: "Inception",
        category: "text",
        addedDate: new Date("2026-10-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Inception's 50% launch rate. Recheck when the promotion ends.
        cost: {
            promptTextTokens: perMillion(0.1),
            promptCachedTokens: perMillion(0.01),
            completionTextTokens: perMillion(0.35),
        },
        title: "Mercury 3",
        description:
            "Generate fast text replies for a search assistant or a voice app.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "cohere/command-a-plus": {
        supportedParameters: CHAT_PARAMETERS.openRouterCohere,
        aliases: [
            "cohere-command-a-plus",
            "command-a-plus-05-2026",
            "cohere-command-a-plus-05-2026",
            "command-a-plus",
        ],
        provider: "openrouter",
        publisher: "Cohere",
        category: "text",
        addedDate: new Date("2026-07-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Cohere's OpenRouter route, including the 5.5% credit-purchase fee.
            promptTextTokens: perMillion(0.3) * 1.055,
            promptCachedTokens: perMillion(0.15) * 1.055,
            completionTextTokens: perMillion(1.5) * 1.055,
        },
        title: "Command A+",
        description:
            "Ask questions across languages, drawing on long documents and external tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "qwen/qwen3-coder-30b-a3b-instruct": {
        supportedParameters: CHAT_PARAMETERS.bedrockQwenCoder,
        aliases: ["qwen3-coder", "qwen3-coder-30b-a3b-instruct", "qwen-coder"],
        provider: "openrouter",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // SiliconFlow FP8 through OpenRouter, including its 5.5% fee.
            promptTextTokens: perMillion(0.07) * 1.055,
            // The receipt reports cache hits at the full input rate.
            promptCachedTokens: perMillion(0.07) * 1.055,
            completionTextTokens: perMillion(0.28) * 1.055,
        },
        title: "Qwen3 Coder 30B",
        description:
            "Turn a written description into code or get a quick fix for an existing snippet.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "mistralai/mistral-small-3.2": {
        supportedParameters: CHAT_PARAMETERS.openRouterMistralSmall32,
        aliases: [
            "mistral-small-3.1",
            "mistral-small-2503",
            "mistral-small-3.2-24b-instruct-2506",
            "mistral-small-3.2",
        ],
        provider: "openrouter",
        publisher: "Mistral",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter bills DeepInfra's flex rate (receipts, 2026-12-24)
            // plus the 5.5% credit fee. It may bill the standard rate instead,
            // so the receipt settles the debit.
            promptTextTokens: perMillion(0.06) * 1.055,
            completionTextTokens: perMillion(0.16) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Mistral Small 3.2",
        description:
            "Give instructions in plain language to call a function, such as looking up a record.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "mistralai/mistral-small-4": {
        supportedParameters: CHAT_PARAMETERS.mistralSmall4,
        aliases: [
            "mistral-4",
            "mistral-small",
            "mistral-small-4",
            "mistral-small-2603",
            "mistral",
        ],
        provider: "mistral",
        publisher: "Mistral",
        category: "text",
        addedDate: new Date("2026-05-15").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // Mistral direct API, verified 2026-09-20.
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.015),
            promptImageTokens: perMillion(0.15),
            completionTextTokens: perMillion(0.6),
        },
        title: "Mistral Small 4",
        description:
            "Match a diagram to its written explanation or ask how an image supports a claim.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 8,
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "mistralai/mistral-5-flash": {
        supportedParameters: CHAT_PARAMETERS.mistralSmall4,
        aliases: [],
        provider: "openrouter",
        publisher: "Mistral",
        category: "text",
        addedDate: new Date("2026-12-17").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // OpenRouter's Mistral endpoint at its 50% launch discount
            // through 2026-12-31, plus the 5.5% credit fee. The quoted rate
            // is an estimate; use the OpenRouter receipt to settle the debit.
            promptTextTokens: perMillion(0.105) * 1.055,
            promptCachedTokens: perMillion(0.0125) * 1.055,
            promptImageTokens: perMillion(0.105) * 1.055,
            completionTextTokens: perMillion(0.3) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Mistral 5 Flash",
        description:
            "Work through harder reasoning, tool use and image analysis over a million-token context.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "mistralai/mistral-5-nano": {
        supportedParameters: CHAT_PARAMETERS.mistralSmall4,
        aliases: [],
        provider: "openrouter",
        publisher: "Mistral",
        category: "text",
        addedDate: new Date("2026-12-17").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // OpenRouter's Mistral endpoint at its 50% launch discount
            // through 2026-12-31, plus the 5.5% credit fee. The quoted rate
            // is an estimate; use the OpenRouter receipt to settle the debit.
            promptTextTokens: perMillion(0.0525) * 1.055,
            promptCachedTokens: perMillion(0.00625) * 1.055,
            promptImageTokens: perMillion(0.0525) * 1.055,
            completionTextTokens: perMillion(0.15) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Mistral 5 Nano",
        description:
            "Run low-cost reasoning, tool calls and image analysis over a million-token context.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "openai/gpt-audio-mini": {
        supportedParameters: CHAT_PARAMETERS.azureAudio,
        aliases: [
            "gpt-audio-mini",
            "gpt-audio-mini-2025-12-15",
            "gpt-4o-mini-audio-preview",
            "gpt-4o-mini-audio-preview-2024-12-17",
            "openai-audio",
        ],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        // Provider retires this route on 2027-06-15.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.6),
            completionTextTokens: perMillion(2.4),
            promptAudioTokens: perMillion(10.0),
            completionAudioTokens: perMillion(20.0),
        },
        title: "GPT Audio Mini",
        description:
            "Ask a question out loud and get the answer in speech or text.",
        voices: [...AUDIO_VOICES],
        inputModalities: ["text", "audio"],
        outputModalities: ["audio", "text"],
        tools: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "openai/gpt-audio-1.5": {
        supportedParameters: CHAT_PARAMETERS.azureAudio,
        aliases: [
            "gpt-audio",
            "gpt-audio-1.5",
            "gpt-audio-2025-12-15",
            "openai-audio-large",
        ],
        provider: "azure",
        publisher: "OpenAI",
        category: "text",
        addedDate: new Date("2026-04-02").getTime(),
        // Provider retires this route on 2027-08-24.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            // Azure GPT Audio 1.5 Global meters, verified against account
            // usage and Retail Prices on 2026-08-24.
            promptTextTokens: perMillion(2.5),
            completionTextTokens: perMillion(10.0),
            promptAudioTokens: perMillion(32.0),
            completionAudioTokens: perMillion(64.0),
        },
        title: "GPT Audio 1.5",
        description:
            "Carry on a natural-sounding voice conversation or ask for a written reply.",
        voices: [...AUDIO_VOICES],
        inputModalities: ["text", "audio"],
        outputModalities: ["audio", "text"],
        tools: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "google/gemini-3-flash-preview": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini3,
        aliases: ["gemini-3-flash-preview", "gemini-3-flash"],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.5),
            promptCachedTokens: perMillion(0.05),
            promptCacheWriteTokens: perMillion(0.5),
            promptAudioTokens: perMillion(1.0),
            promptImageTokens: perMillion(0.5),
            promptVideoTokens: perMillion(0.5),
            completionTextTokens: perMillion(3.0),
        },
        billing: withVertexCacheStorage(GEMINI_3_SEARCH_BILLING, 1.0),
        title: "Gemini 3 Flash Preview",
        description:
            "Find answers in long documents and look up supporting information on the web.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-3.7-flash": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: ["gemini-3.6-flash", "gemini-3.5-flash", "gemini"],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-05-19").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Google's promotional pricing runs through 2026-12-31; list rates
        // double on 2027-01-01 and need another update then.
        cost: {
            promptTextTokens: perMillion(0.75),
            promptCachedTokens: perMillion(0.075),
            promptCacheWriteTokens: perMillion(0.75),
            promptAudioTokens: perMillion(0.75),
            promptImageTokens: perMillion(0.75),
            promptVideoTokens: perMillion(0.75),
            completionTextTokens: perMillion(3.75),
        },
        billing: withVertexCacheStorage(GEMINI_3_SEARCH_BILLING, 0.5),
        title: "Gemini 3.7 Flash",
        description:
            "Ask about a recording, image, or video clip and check details with a web search.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-3.8-flash": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-09-02").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Google's introductory pricing ends 2026-12-31.
        cost: {
            promptTextTokens: perMillion(0.75),
            promptCachedTokens: perMillion(0.075),
            promptCacheWriteTokens: perMillion(0.75),
            promptAudioTokens: perMillion(0.75),
            promptImageTokens: perMillion(0.75),
            promptVideoTokens: perMillion(0.75),
            completionTextTokens: perMillion(3.75),
        },
        billing: withVertexCacheStorage(GEMINI_3_SEARCH_BILLING, 0.5),
        title: "Gemini 3.8 Flash",
        description:
            "Work through a coding task with quick feedback from screenshots, audio, or video.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-4-hydrogen": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-11-12").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.075),
            promptCacheWriteTokens: perMillion(1.5),
            promptAudioTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptVideoTokens: perMillion(1.5),
            completionTextTokens: perMillion(7.5),
        },
        billing: GEMINI_3_SEARCH_BILLING,
        title: "Gemini 4 Hydrogen",
        description:
            "High-throughput agentic model for long-horizon coding, tool use and multimodal analysis with a 1M-token context",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3000,
        maxReferenceVideos: 10,
        tools: true,
        search: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-helium": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [],
        provider: "vercel",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-12-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Vercel and global Vertex publish the same rates.
        cost: {
            promptTextTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.075),
            promptCacheWriteTokens: perMillion(1.5),
            promptAudioTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptVideoTokens: perMillion(1.5),
            completionTextTokens: perMillion(7.5),
        },
        billing: GEMINI_3_SEARCH_BILLING,
        title: "Gemini Helium",
        description:
            "High-volume model for coding, document analysis, mixed-length video and parallel subagents, with a 1M-token context",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3000,
        maxReferenceVideos: 10,
        tools: true,
        search: true,
        primarySupportsSearch: false,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-4-carbon": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-11-11").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Vertex global list rates (2026-11-11). The 50% credit-back promotion
        // through 2026-11-30 is not priced in, matching Gemini 4 Argon.
        cost: {
            promptTextTokens: perMillion(4),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(4), // No Vertex cache-write rate listed; input rate assumed.
            promptAudioTokens: perMillion(4),
            promptImageTokens: perMillion(4),
            promptVideoTokens: perMillion(4),
            completionTextTokens: perMillion(20),
        },
        billing: GEMINI_3_SEARCH_BILLING,
        title: "Gemini 4 Carbon",
        description:
            "Plan changes across a large coding project with room for many files in one request.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3000, // Vertex Carbon shares this limit with documents.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-4-neon": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-11-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Vertex global pricing announced on 2026-11-18; use list rates.
        cost: {
            promptTextTokens: perMillion(3),
            promptCachedTokens: perMillion(0.15),
            promptCacheWriteTokens: perMillion(3),
            promptAudioTokens: perMillion(3),
            promptImageTokens: perMillion(3),
            promptVideoTokens: perMillion(3),
            completionTextTokens: perMillion(15),
        },
        billing: GEMINI_3_SEARCH_BILLING,
        title: "Gemini 4 Neon",
        description:
            "Multimodal reasoning for coding and tool use, with native web search",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3000,
        maxReferenceVideos: 10,
        tools: true,
        search: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-4-argon": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-10-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Vertex global list rates (2026-10-13). Vertex invoices these and
        // returns 50% as credits through 2026-11-30; that promo is not priced in.
        cost: {
            promptTextTokens: perMillion(4),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(4),
            promptAudioTokens: perMillion(4),
            promptImageTokens: perMillion(4),
            promptVideoTokens: perMillion(4),
            completionTextTokens: perMillion(20),
        },
        billing: GEMINI_3_SEARCH_BILLING,
        title: "Gemini 4 Argon",
        description:
            "Investigate complex questions using documents, images, recordings, and web search together.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-3.5-flash-lite": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini35,
        aliases: [
            "gemini-flash-lite-3.1",
            "gemini-3.1-flash-lite",
            "gemini-3.1-flash-lite-preview",
            "gemini-flash-lite",
            "gemini-3.5-flash-lite",
            "gemini-flash-lite-3.5",
        ],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2026-04-03").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.03),
            promptCacheWriteTokens: perMillion(0.3),
            promptAudioTokens: perMillion(0.3),
            promptImageTokens: perMillion(0.3),
            promptVideoTokens: perMillion(0.3),
            completionTextTokens: perMillion(2.5),
        },
        billing: withVertexCacheStorage(GEMINI_3_SEARCH_BILLING, 1.0),
        title: "Gemini 3.5 Flash Lite",
        description:
            "Process large batches of text, images, audio, or video quickly.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-2.5-flash-lite": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini25,
        aliases: ["gemini-2.5-flash-lite", "gemini-fast"],
        provider: "vercel",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2025-12-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.1), // per 1M tokens
            promptCachedTokens: perMillion(0.01), // per 1M tokens
            promptCacheWriteTokens: perMillion(0.1), // per 1M tokens
            promptAudioTokens: perMillion(0.3), // per 1M tokens
            promptImageTokens: perMillion(0.1), // per 1M tokens
            promptVideoTokens: perMillion(0.1), // per 1M tokens
            completionTextTokens: perMillion(0.4), // per 1M tokens
        },
        // Vercel counts audio as text tokens; only its receipt has the audio rate.
        billing: { resolveTotalCost: reportedTextCost(1, "vercel") },
        title: "Gemini 2.5 Flash Lite",
        description:
            "Ask everyday questions about photos, recordings, video, or text at low cost.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        search: false,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "deepseek/deepseek-v4.1-flash-1017": {
        // Azure accepts none, high and max for reasoning_effort.
        supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
        // Azure retired V4 Flash 0731 (2026-12-03) and V4.1 Flash
        // (2026-12-15); their IDs and aliases now call this release.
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
        priceMultiplier: 0.75,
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
    },
    "deepseek/deepseek-v4.1-flash-1214": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
        aliases: [],
        provider: "fireworks",
        publisher: "DeepSeek",
        category: "text",
        addedDate: new Date("2026-12-14").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        // Fireworks standard serverless rates (2026-12-15).
        cost: {
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.003),
            completionTextTokens: perMillion(0.6),
        },
        title: "DeepSeek V4.1 Flash 1214",
        description:
            "Call tools in parallel while working through multi-step coding and computer-use tasks.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "deepseek/deepseek-v4-flash-vision-exp": {
        supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
        aliases: [],
        provider: "deepinfra",
        publisher: "DeepSeek",
        category: "text",
        addedDate: new Date("2026-09-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // DeepInfra rates (2026-09-23): list $0.44/$1.32 with an open-ended
        // 51% discount.
        cost: {
            promptTextTokens: perMillion(0.2156),
            promptCachedTokens: perMillion(0.0069),
            promptImageTokens: perMillion(0.2156),
            completionTextTokens: perMillion(0.6468),
        },
        title: "DeepSeek V4 Flash Vision Exp",
        description:
            "Use a screenshot alongside code to diagnose a problem and plan the next tool call.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 30,
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemma-4-26b-a4b-it": {
        supportedParameters: CHAT_PARAMETERS.openRouterGemma,
        aliases: [
            "gemma-4",
            "gemma-4-26b",
            "gemma-4-26b-a4b",
            "gemma-4-26b-a4b-it",
            "gemma",
        ],
        provider: "openrouter",
        addedDate: new Date("2026-05-08").getTime(),
        publisher: "Google",
        category: "text",
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter Chutes FP4 (2026-12-23), including the 5.5% credit fee.
            promptTextTokens: perMillion(0.04) * 1.055,
            promptCachedTokens: perMillion(0.0108) * 1.055,
            promptImageTokens: perMillion(0.04) * 1.055,
            completionTextTokens: perMillion(0.146) * 1.055,
        },
        title: "Gemma 4 26B A4B",
        description:
            "Chat about text and images with a compact model whose weights are publicly available.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "google/gemma-4-31b-it": {
        supportedParameters: CHAT_PARAMETERS.deepinfraGemma431,
        aliases: [
            "gemma-large",
            "gemma-4-31b-it",
            "gemma-4-31b",
            "google/gemma-4-31b-it:turbo",
        ],
        provider: "deepinfra",
        addedDate: new Date("2026-07-18").getTime(),
        publisher: "Google",
        category: "text",
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra fp4 turbo list rates (2026-12-24), no gateway fee.
            promptTextTokens: perMillion(0.09),
            promptCachedTokens: perMillion(0.05),
            promptImageTokens: perMillion(0.09),
            completionTextTokens: perMillion(0.34),
        },
        title: "Gemma 4 31B",
        description:
            "Adjust the reasoning effort when asking questions about text and images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "deepseek/deepseek-v4-pro": {
        supportedParameters: CHAT_PARAMETERS.deepseekV4Pro,
        aliases: ["deepseek-v4-pro", "deepseek-pro"],
        provider: "deepinfra",
        publisher: "DeepSeek",
        category: "text",
        addedDate: new Date("2026-04-24").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra standard tier (2026-12-23): the same rate all day.
            promptTextTokens: perMillion(1.3),
            promptCachedTokens: perMillion(0.1),
            completionTextTokens: perMillion(2.6),
        },
        billing: { resolveTotalCost: reportedTextCost(1, "deepinfra") },
        title: "DeepSeek V4 Pro 0813",
        description:
            "Work through difficult programming problems with room for extensive code and documentation.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "x-ai/grok-4.20": {
        supportedParameters: CHAT_PARAMETERS.azureGrokReasoning,
        aliases: [
            "grok-fast",
            "grok-4-1-fast",
            "grok-4-1-fast-non-reasoning",
            "grok-legacy",
            "grok-4",
            "grok-4-fast",
            "grok-4-20-non-reasoning",
            "grok-non-reasoning",
            "grok-4-20-reasoning",
            "grok-4-20",
            "grok-4-1-fast-reasoning",
            "grok",
        ],
        provider: "azure",
        publisher: "xAI",
        category: "text",
        addedDate: new Date("2025-11-10").getTime(),
        // Provider retires this route on 2027-04-06.
        priceMultiplier: 0.75,
        paidOnly: false,
        // Azure Global Standard meters "Grok 4.2 Inp/Outp glbl" ($1.25 / $2.50
        // per 1M, effective 2026-05-01). Azure has no Grok 4.2 cached meter:
        // cached tokens bill on the input meter.
        cost: {
            promptTextTokens: perMillion(1.25),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(1.25),
            completionTextTokens: perMillion(2.5),
        },
        title: "Grok 4.20",
        description:
            "Chat about text or images and turn on deeper reasoning when needed.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "x-ai/grok-4.3": {
        supportedParameters: CHAT_PARAMETERS.azureGrokReasoning,
        aliases: ["grok-4.3", "grok-4-3", "grok-reasoning", "grok-large"],
        provider: "azure",
        publisher: "xAI",
        category: "text",
        addedDate: new Date("2026-05-26").getTime(),
        // Provider retires this route on 2027-05-12.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(1.25),
            promptCachedTokens: perMillion(0.2),
            promptImageTokens: perMillion(1.25),
            completionTextTokens: perMillion(2.5),
        },
        title: "Grok 4.3",
        description:
            "Compare figures across reports, with images and long documents in the same request.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        // The selected Azure deployment caps prompts at 200K; xAI direct's 1M
        // window and 200K+ price tier do not apply to this route.
        contextLength: 200000,
        isSpecialized: false,
    },
    "x-ai/grok-4.6": {
        supportedParameters: CHAT_PARAMETERS.azureGrok46,
        aliases: ["grok-4.5", "grok-4-5", "grok-4.6"],
        provider: "azure",
        publisher: "xAI",
        category: "text",
        addedDate: new Date("2026-07-18").getTime(),
        // Provider retires this route on 2027-08-24.
        paidOnly: false,
        priceMultiplier: 0.75,
        // Microsoft Foundry Global Standard rates, published August 26, 2026.
        // The direct route reports image tokens separately from text tokens.
        cost: {
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.5),
            promptImageTokens: perMillion(2),
            completionTextTokens: perMillion(6),
        },
        title: "Grok 4.6",
        description:
            "Analyze source material for research or work through a programming question.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        // Azure's Global Standard deployment is capped at 200K context.
        contextLength: 200000,
        isSpecialized: false,
    },
    "x-ai/grok-4.7": {
        supportedParameters: CHAT_PARAMETERS.grok47,
        aliases: [],
        provider: "azure",
        publisher: "xAI",
        category: "text",
        addedDate: new Date("2026-09-21").getTime(),
        paidOnly: false,
        // Azure startup credits pay this route; users pay 75% of list price.
        priceMultiplier: 0.75,
        // Azure Foundry Global Standard rates, checked 2026-12-09.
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
                    label: "Long context (200K+)",
                    description:
                        "At least 200,000 prompt tokens; all token prices double for the full request.",
                },
            },
            "<200K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "<200K",
                        "long_context": "≥200K",
                    },
                },
            ],
        ),
        title: "Grok 4.7",
        description:
            "Carry out long coding or research tasks that need repeated tool calls.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 500000,
        isSpecialized: false,
    },
    "google/gemini-2.5-flash-lite:search": {
        supportedParameters: [
            ...CHAT_PARAMETERS.gemini25Search,
            "reasoning_effort",
        ],
        aliases: [
            "gemini-2.5-flash-search",
            "gemini-2.5-flash-lite-search",
            "gemini-search-fast",
            "gemini-3.1-flash-lite-search",
            "gemini-3.5-flash-lite-search",
            "gemini-search-large",
            "gemini-3.6-flash-search",
            "gemini-3.5-flash-search",
            "gemini-search",
        ],
        provider: "openrouter",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2025-10-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // AI Studio rates plus the OpenRouter credit-purchase fee.
        cost: {
            promptTextTokens: perMillion(0.1) * 1.055,
            promptCachedTokens: perMillion(0.01) * 1.055,
            promptCacheWriteTokens: perMillion(0.1) * 1.055,
            promptAudioTokens: perMillion(0.3) * 1.055,
            promptImageTokens: perMillion(0.1) * 1.055,
            promptVideoTokens: perMillion(0.1) * 1.055,
            completionTextTokens: perMillion(0.4) * 1.055,
        },
        billing: {
            ...openRouterGeminiBilling({
                searchCostPerThousandRequests: 7 * 1.055,
                storageCostPerMillionTokenHours: 1 * 1.055,
            }),
            resolveTotalCost: reportedTextCost(1.055),
        },
        title: "Gemini 2.5 Flash Lite Search",
        description:
            "Look up recent information on the web and get an answer grounded in the results.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: false,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "respan/span-01-lite": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "openrouter",
        publisher: "Respan",
        category: "decision",
        addedDate: new Date("2026-09-30").getTime(),
        priceMultiplier: 1, // Free upstream, so billed at zero.
        // Free upstream, so Quest balance can reach it at no cost.
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0),
            completionTextTokens: perMillion(0),
        },
        title: "Span-01 Lite",
        description:
            "Estimate whether a conversation shows the behavior described in a plain-text yes/no question. Respan retains prompts and excludes them from training.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        isSpecialized: true,
    },
    "typesafe/jev-1.14": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: ["jev", "typesafe/jev", "typesafe/jev-1.13"],
        provider: "vercel",
        publisher: "TypeSafe",
        category: "decision",
        addedDate: new Date("2026-09-17").getTime(),
        priceMultiplier: 1, // Billed at cost, no margin.
        paidOnly: true,
        cost: {
            // Vercel TypeSafe route (2026-11-03), with no gateway surcharge.
            promptTextTokens: perMillion(0.042),
            completionTextTokens: perMillion(0),
        },
        title: "Jev",
        description:
            "Get calibrated confidence for choices, scores, and yes/no answers.",
        // Its own request shape, so it is offered on the decisions route and
        // the chat adapter only — /text returns plain content and has nothing
        // to return here.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        // 64k for state + questions together; 32k for state + the longest
        // question. https://docs.typesafe.ai/models#context-length
        contextLength: 64000,
        isSpecialized: true,
    },
    "typesafe/jev-1.16": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "vercel",
        publisher: "TypeSafe",
        category: "decision",
        addedDate: new Date("2026-12-17").getTime(),
        priceMultiplier: 1, // Billed at cost, no margin.
        paidOnly: true,
        cost: {
            get promptTextTokens() {
                return jev116InputTokenCost();
            },
            completionTextTokens: perMillion(0),
        },
        title: "Jev 1.16",
        description:
            "Get calibrated confidence for choices, scores, and yes/no answers.",
        // Its own request shape, so it is offered on the decisions route and
        // the chat adapter only — /text returns plain content and has nothing
        // to return here.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        // Vercel lists 32k for state + questions together.
        contextLength: 32000,
        isSpecialized: true,
    },
    "baseten/bison-1": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "vercel",
        publisher: "Baseten",
        category: "decision",
        addedDate: new Date("2026-11-20").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.1),
            completionTextTokens: perMillion(0),
        },
        title: "Bison 1",
        maxReferenceImages: 16,
        description:
            "A 31B-parameter decision model that scores predefined choices and classifications with calibrated probabilities from text, JSON or image context.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 32768,
        isSpecialized: true,
    },
    "baseten/groundhog-1": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "vercel",
        publisher: "Baseten",
        category: "decision",
        addedDate: new Date("2026-11-20").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.035),
            completionTextTokens: perMillion(0),
        },
        title: "Groundhog 1",
        description:
            "An efficient 4B-active-parameter decision model that returns calibrated confidence for yes/no, multiple-choice and ordered-score questions over text, JSON and images.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 16384,
        isSpecialized: true,
    },
    "jaredpalmer/kev-4b": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "openrouter",
        publisher: "Jared Palmer",
        category: "decision",
        addedDate: new Date("2026-09-30").getTime(),
        priceMultiplier: 1, // Billed at cost, no margin.
        paidOnly: true,
        cost: {
            // OpenRouter list price plus its 5.5% credit fee, as every
            // OpenRouter route records.
            promptTextTokens: perMillion(0.042) * 1.055,
            completionTextTokens: perMillion(0),
        },
        title: "Kev 4B",
        description:
            "Get choices, scores, or probabilities from a small open-weight model with zero prompt retention.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 8192,
        isSpecialized: true,
    },
    "perplexity/pplx-decider-v1.3": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        // Perplexity's successors keep resolving here: V1.3 replaced V1.2,
        // which replaced V1.1.
        aliases: [
            "perplexity/pplx-decider-v1.2",
            "perplexity/pplx-decider-v1.1-27b",
        ],
        provider: "vercel",
        publisher: "Perplexity",
        category: "decision",
        addedDate: new Date("2026-12-18").getTime(),
        priceMultiplier: 1, // Billed at cost, no margin.
        paidOnly: true,
        cost: {
            // Vercel AI Gateway list price, the cheapest route. Perplexity
            // keeps V1.3 at the V1.2 rates.
            promptTextTokens: perMillion(0.02),
            completionTextTokens: perMillion(0),
        },
        title: "Decider V1.3",
        description:
            "Score or classify long passages of text with a 262K-token context window.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 262144,
        isSpecialized: true,
    },
    "cloudflare/clef-2": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "openrouter",
        publisher: "Cloudflare",
        category: "decision",
        addedDate: new Date("2026-12-11").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // OpenRouter input rate including its 5.5% credit-purchase fee.
            promptTextTokens: perMillion(0.24) * 1.055,
            promptCachedTokens: perMillion(0.24) * 1.055,
            promptImageTokens: perMillion(0.24) * 1.055,
            completionTextTokens: perMillion(0),
        },
        title: "Clef 2",
        description:
            "Score typed questions against text, structured JSON, or images and return probabilities for each option.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 65536,
        isSpecialized: true,
    },
    "nace-ai/drex-max-v2": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "vercel",
        publisher: "Nace.AI",
        category: "decision",
        addedDate: new Date("2026-12-11").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.04),
            promptCachedTokens: perMillion(0.04),
            promptImageTokens: perMillion(0.04),
            completionTextTokens: 0,
        },
        title: "Drex Max v2",
        description:
            "Answer up to 16 yes/no, multiple-choice, or ordinal questions about text or images in one pass.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 262144,
        isSpecialized: true,
    },
    "liquid/d1.3-ultra": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "vercel",
        publisher: "Liquid AI",
        category: "decision",
        addedDate: new Date("2026-12-01").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.042),
            promptCachedTokens: perMillion(0.042),
            completionTextTokens: perMillion(0),
        },
        title: "Liquid d1.3 Ultra",
        description:
            "Score typed yes/no, multiple-choice, and scale questions against text or image context, returning calibrated probabilities without output-token generation.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 65536,
        isSpecialized: true,
    },
    "liquid/d1.2": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: ["d1.2", "liquid/d1"],
        provider: "vercel",
        publisher: "Liquid AI",
        category: "decision",
        addedDate: new Date("2026-11-17").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.02),
            promptCachedTokens: perMillion(0.02),
            completionTextTokens: perMillion(0),
        },
        title: "d1.2",
        description:
            "Get choices, scores, or probabilities for questions about text or JSON data.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 65536,
        isSpecialized: true,
    },
    "inferenceport-ai/ipai-3-flash": {
        supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "text",
        addedDate: new Date("2026-12-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // InferencePort /v1/models list price (2026-11-01): $0.40 per
            // million input and $1.60 per million output tokens.
            promptTextTokens: perMillion(0.4),
            // Listed input_cache_read is 0 (2026-12-15).
            promptCachedTokens: 0,
            completionTextTokens: perMillion(1.6),
        },
        billing: { resolveTotalCost: reportedInferencePortCost },
        title: "IPAI-3 Flash",
        description:
            "Fast, cost-efficient routing that escalates hard prompts to a verification pass",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 256000,
        isSpecialized: false,
    },
    "inferenceport-ai/ipai-3-pro": {
        supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "text",
        addedDate: new Date("2026-12-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // InferencePort /v1/models list price (2026-11-01): $2.00 per
            // million input and $5.50 per million output tokens.
            promptTextTokens: perMillion(2),
            // Listed input_cache_read is 0 (2026-12-15).
            promptCachedTokens: 0,
            completionTextTokens: perMillion(5.5),
        },
        billing: { resolveTotalCost: reportedInferencePortCost },
        title: "IPAI-3 Pro",
        description:
            "Balanced specialist routing with cross-checked answers and weighted voting on maths",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 256000,
        isSpecialized: false,
    },
    "inferenceport-ai/ipai-3-max": {
        supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "text",
        addedDate: new Date("2026-12-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // InferencePort /v1/models list price (2026-11-01): $3.60 per
            // million input and $12.00 per million output tokens.
            promptTextTokens: perMillion(3.6),
            // Listed input_cache_read is 0 (2026-12-15).
            promptCachedTokens: 0,
            completionTextTokens: perMillion(12),
        },
        billing: { resolveTotalCost: reportedInferencePortCost },
        title: "IPAI-3 Max",
        description:
            "Multi-step coding and technical analysis with specialist cross-checking",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 256000,
        isSpecialized: false,
    },
    "inferenceport-ai/ipai-3-ultra": {
        supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "text",
        addedDate: new Date("2026-12-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // InferencePort /v1/models list price (2026-11-01): $5.50 per
            // million input and $20.00 per million output tokens.
            promptTextTokens: perMillion(5.5),
            // Listed input_cache_read is 0 (2026-12-15).
            promptCachedTokens: 0,
            completionTextTokens: perMillion(20),
        },
        billing: { resolveTotalCost: reportedInferencePortCost },
        title: "IPAI-3 Ultra",
        description:
            "Complex research and programming with multi-model evaluation and critical review",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 256000,
        isSpecialized: false,
    },
    "inferenceport-ai/lightning-text-v2.1": {
        supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "text",
        addedDate: new Date("2026-10-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // InferencePort /v1/models list price (2026-10-02): $0.75 per
            // million input and output tokens.
            promptTextTokens: perMillion(0.75),
            // Listed input_cache_read is 0 (2026-12-15).
            promptCachedTokens: 0,
            completionTextTokens: perMillion(0.75),
        },
        billing: { resolveTotalCost: reportedInferencePortCost },
        title: "Lightning Text v2.1",
        description:
            "Route each prompt to a fast model, including Qwen3.8 27B, with support for images, tools, and JSON replies.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 128000,
        isSpecialized: false,
    },
    "inferenceport-ai/lightning-text-v2": {
        supportedParameters: CHAT_PARAMETERS.inferenceportLightning,
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "text",
        addedDate: new Date("2026-10-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // InferencePort /v1/models list price (2026-10-02): $0.75 per
            // million input and output tokens.
            promptTextTokens: perMillion(0.75),
            // Listed input_cache_read is 0 (2026-12-15).
            promptCachedTokens: 0,
            completionTextTokens: perMillion(0.75),
        },
        billing: { resolveTotalCost: reportedInferencePortCost },
        title: "Lightning Text v2",
        description:
            "Let a router choose a fast model for image questions, tool calls, or JSON replies.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 128000,
        isSpecialized: false,
    },
    "microsoft/microsoft-decision-1.1": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "decision",
        addedDate: new Date("2026-11-17").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            // Azure East US Global Standard retail meter, verified 2026-11-17.
            promptTextTokens: perMillion(0.042),
            completionTextTokens: perMillion(0),
        },
        title: "Microsoft-Decision-1.1",
        description:
            "Route requests quickly by estimating how likely each option is to be the right choice.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 32768,
        isSpecialized: true,
    },
    "heygen/heygen-decision-1": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "openrouter",
        publisher: "HeyGen",
        category: "decision",
        addedDate: new Date("2026-11-20").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // Fee-inclusive list rate. The receipt captures the actual route cost.
            promptTextTokens: perMillion(0.14) * 1.055,
            completionTextTokens: perMillion(0),
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "HeyGen Decision 1",
        description:
            "Typed yes/no, choice and score decisions over text, images, audio and video.",
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 131072,
        isSpecialized: true,
    },
    "microsoft/microsoft-decision-1": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "decision",
        addedDate: new Date("2026-10-09").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            // Azure Retail Prices "Microsoft Decision 1 1M Tokens" (2026-10-23),
            // the model's only meter.
            promptTextTokens: perMillion(0.042),
            completionTextTokens: perMillion(0),
        },
        title: "Microsoft-Decision-1",
        description: "Estimate the probability of each option in a fixed list.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 32768,
        isSpecialized: true,
    },
    "openai/gpt-6-luna-decisions": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "decision",
        addedDate: new Date("2026-10-07").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            // Foundry Decisions: $0.10/M input through 272K tokens.
            // Output is free; cache reads and writes are subsets of input.
            promptTextTokens: perMillion(0.1),
            promptCachedTokens: perMillion(0.01),
            promptCacheWriteTokens: perMillion(0.125),
            completionTextTokens: perMillion(0),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(0.2),
                    promptCachedTokens: perMillion(0.02),
                    promptCacheWriteTokens: perMillion(0.25),
                    completionTextTokens: perMillion(0),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 input tokens; the input rate doubles for the full request.",
                },
            },
            "≤272K context",
            [
                {
                    key: "context",
                    label: "Context",
                    unit: "tokens",
                    values: { "": "≤272K", long_context: ">272K" },
                },
            ],
        ),
        title: "GPT-6 Luna Decisions",
        description:
            "Get probabilities and confidence scores for decisions about text.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 1050000,
        isSpecialized: true,
    },
    "google/gemini-decision-1": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "decision",
        addedDate: new Date("2026-11-12").getTime(),
        priceMultiplier: 1, // Billed at cost, no margin.
        paidOnly: true,
        cost: {
            // All input modalities share the same rate.
            promptAudioTokens: perMillion(0.1),
            promptImageTokens: perMillion(0.1),
            promptVideoTokens: perMillion(0.1),
            promptTextTokens: perMillion(0.1),
            completionTextTokens: perMillion(0),
        },
        title: "Gemini Decision 1",
        description:
            "Score yes/no, multiple-choice, and ordered-scale questions about text, images, audio, and video in one request.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 262144,
        maxReferenceImages: 3600,
        maxReferenceVideos: 10,
        isSpecialized: true,
    },
    "google/gemini-decision-2": {
        supportedParameters: CHAT_PARAMETERS.typesafeJev,
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "decision",
        addedDate: new Date("2026-12-16").getTime(),
        priceMultiplier: 1, // Billed at cost, no margin.
        paidOnly: true,
        cost: {
            // All input modalities share the same rate.
            promptAudioTokens: perMillion(0.1),
            promptImageTokens: perMillion(0.1),
            promptVideoTokens: perMillion(0.1),
            promptTextTokens: perMillion(0.1),
            completionTextTokens: perMillion(0),
        },
        title: "Gemini Decision 2",
        description:
            "Return yes/no probabilities across the full 0 to 1 range and spread-aware rubric confidence for text, images, audio, and video.",
        // Same request shape as Jev: decisions route and chat adapter only.
        supportedEndpoints: ["/alpha/decisions", "/v1/chat/completions"],
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        tools: false,
        reasoning: false,
        contextLength: 262144,
        maxReferenceImages: 3600,
        maxReferenceVideos: 10,
        isSpecialized: true,
    },
    "pollinations/midijourney": {
        supportedParameters: CHAT_PARAMETERS.azureGptMini,
        aliases: ["midijourney"],
        provider: "azure",
        publisher: "Pollinations",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        // Its Azure gpt-5.4-mini route.
        // Provider retires this route on 2027-09-21.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.75),
            promptCachedTokens: perMillion(0.075),
            completionTextTokens: perMillion(4.5),
        },
        title: "MIDIjourney",
        description:
            "Turn a description of a tune into MIDI notation you can play.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        isSpecialized: true,
    },
    "pollinations/midijourney-large": {
        supportedParameters: CHAT_PARAMETERS.azureGpt,
        aliases: ["midijourney-large"],
        provider: "azure",
        publisher: "Pollinations",
        category: "text",
        addedDate: new Date("2026-03-23").getTime(),
        // Its Azure gpt-5.5 route.
        // Provider retires this route on 2027-10-26.
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(5.0),
            promptCachedTokens: perMillion(0.5),
            completionTextTokens: perMillion(30.0),
        },
        // Uses the same Azure GPT-5.5 deployment as openai-large.
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(10.0),
                    promptCachedTokens: perMillion(1.0),
                    completionTextTokens: perMillion(45.0),
                },
            },
            longContextAbove(272_000),
            {
                long_context: {
                    label: "Long context (>272K)",
                    description:
                        "More than 272,000 prompt tokens; the higher rates apply to the whole request.",
                },
            },
            "≤272K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤272K",
                        "long_context": ">272K",
                    },
                },
            ],
        ),
        title: "MIDIjourney Large",
        description:
            "Compose a detailed MIDI arrangement from a description of the music you have in mind.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        isSpecialized: true,
    },
    "anthropic/claude-haiku-4.5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeSampling,
        aliases: ["claude-haiku-4.5", "claude-haiku", "claude-fast"],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2025-12-01").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(1),
            promptCachedTokens: perMillion(0.1),
            promptCacheWriteTokens: perMillion(1.25),
            completionTextTokens: perMillion(5),
        },
        title: "Claude Haiku 4.5",
        description:
            "Get quick answers to everyday questions or help with a short coding task.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 200000,
        isSpecialized: false,
    },
    "anthropic/claude-haiku-5.5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-10-07").getTime(),
        paidOnly: true,
        priceMultiplier: 0.75,
        cost: {
            // Anthropic global standard rates (prompts up to 100K tokens);
            // 5-minute cache writes.
            promptTextTokens: perMillion(0.1),
            promptCachedTokens: perMillion(0.01),
            promptCacheWriteTokens: perMillion(0.125),
            completionTextTokens: perMillion(0.5),
        },
        // Prompts over 100K tokens bill every token of the request at 5x
        // input and cache rates and 5x output.
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(0.5),
                    promptCachedTokens: perMillion(0.05),
                    promptCacheWriteTokens: perMillion(0.625),
                    completionTextTokens: perMillion(2.5),
                },
            },
            longContextAbove(100_000),
            {
                long_context: {
                    label: "Long context (>100K)",
                    description:
                        "More than 100,000 prompt tokens; the higher rates apply to the whole request.",
                },
            },
            "≤100K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤100K",
                        "long_context": ">100K",
                    },
                },
            ],
        ),
        title: "Claude Haiku 5.5",
        description:
            "Handle frequent writing and coding requests with reasoning that adapts to the task.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Preserve the image limit across the AWS fallback.
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-sonnet-4.6": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeSampling,
        aliases: ["claude-sonnet-4.6", "claude-sonnet", "claude"],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2025-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Bedrock global.anthropic.claude-sonnet-4-6 global standard rates.
            promptTextTokens: perMillion(3),
            promptCachedTokens: perMillion(0.3),
            promptCacheWriteTokens: perMillion(3.75),
            completionTextTokens: perMillion(15),
        },
        title: "Claude Sonnet 4.6",
        description:
            "Balance response speed and cost for writing, coding, and analysis.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 1000000, // Bedrock global Claude Sonnet 4.6 context window.
        isSpecialized: false,
    },
    "anthropic/claude-sonnet-5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoSampling,
        aliases: ["sonnet-5", "claude-sonnet-5"],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-06-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // AWS Price List global standard meters, published 2026-09-01T18:36:49Z.
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(2.5),
            completionTextTokens: perMillion(10),
        },
        title: "Claude Sonnet 5",
        description:
            "Get a quick second pass on a draft or a reasoned answer to a question.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 1000000, // Bedrock Claude Sonnet 5 context window.
        isSpecialized: false,
    },
    "anthropic/claude-sonnet-5.5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-09-28").getTime(),
        paidOnly: true,
        priceMultiplier: 0.75,
        cost: {
            // Anthropic global standard rates; 5-minute cache writes.
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.1),
            promptCacheWriteTokens: perMillion(2.5),
            completionTextTokens: perMillion(10),
        },
        title: "Claude Sonnet 5.5",
        description:
            "Work through everyday coding tasks quickly, with tools and adaptive reasoning for longer jobs.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Preserve the image limit across the AWS fallback.
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-sonnet-5.6": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-12-21").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Anthropic global standard rates; 5-minute cache writes.
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.1),
            promptCacheWriteTokens: perMillion(2.5),
            completionTextTokens: perMillion(10),
        },
        title: "Claude Sonnet 5.6",
        description:
            "Balance speed and intelligence on everyday coding and agentic work, with tools and adaptive reasoning.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Preserve the image limit across the AWS fallback.
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-opus-4.6": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeSampling,
        aliases: ["claude-opus-4.5", "claude-opus-4.6"],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2025-11-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(0.5),
            promptCacheWriteTokens: perMillion(6.25),
            completionTextTokens: perMillion(25),
        },
        title: "Claude Opus 4.6",
        description:
            "Analyze difficult questions in depth when reasoning quality matters more than speed or cost.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-opus-4.7": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoSampling,
        aliases: ["claude-opus-4.7"],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-04-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(0.5),
            promptCacheWriteTokens: perMillion(6.25),
            completionTextTokens: perMillion(25),
        },
        title: "Claude Opus 4.7",
        description:
            "Investigate a difficult question or a hard-to-trace bug with sustained reasoning.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-opus-5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoSampling,
        aliases: [
            "claude-opus-5",
            "claude-opus-4.8",
            "claude-opus",
            "claude-large",
        ],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-05-29").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Bedrock global.anthropic.claude-opus-5 global standard rates.
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(0.5),
            promptCacheWriteTokens: perMillion(6.25),
            completionTextTokens: perMillion(25),
        },
        title: "Claude Opus 5",
        description:
            "Use frontier reasoning for complex analysis, coding, and projects that take many tool calls.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-opus-5.5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-09-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Anthropic global standard rates; 5-minute cache writes.
        cost: {
            promptTextTokens: perMillion(4),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(5),
            completionTextTokens: perMillion(20),
        },
        title: "Claude Opus 5.5",
        description:
            "Use flagship reasoning to plan and implement demanding changes across a codebase.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Preserve the image limit across the AWS fallback.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-opus-5.5:fast": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "vercel",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-10-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Research preview: Anthropic's fast mode for Opus 5.5 at 2x standard
        // rates, served by Vercel's anthropic/claude-opus-5.5-fast pinned to
        // Anthropic (2026-10-24). Cache writes use the 5-minute rate.
        cost: {
            promptTextTokens: perMillion(8),
            promptCachedTokens: perMillion(0.4),
            promptCacheWriteTokens: perMillion(10),
            completionTextTokens: perMillion(40),
        },
        title: "Claude Opus 5.5 Fast",
        description:
            "Get faster output for interactive coding and tool use at a premium rate.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Same image limit as Opus 5.5.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-opus-5.6": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-12-21").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Anthropic global standard rates; 5-minute cache writes.
        cost: {
            promptTextTokens: perMillion(4),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(5),
            completionTextTokens: perMillion(20),
        },
        title: "Claude Opus 5.6",
        description:
            "Run long agentic coding and knowledge-work tasks, with tools and adaptive reasoning.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Preserve the image limit across the AWS fallback.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-fable-5": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoSampling,
        aliases: ["claude-fable-5"],
        provider: "aws",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-06-11").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Bedrock global.anthropic.claude-fable-5 global standard rates.
            promptTextTokens: perMillion(10),
            promptCachedTokens: perMillion(1),
            promptCacheWriteTokens: perMillion(12.5),
            completionTextTokens: perMillion(50),
        },
        title: "Claude Fable 5",
        description:
            "Use premium frontier reasoning for difficult problems that require a long sequence of tool calls.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Bedrock Converse image limit.
        tools: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-fable-5.2": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-11-09").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Bedrock global standard rates, verified 2026-11-09.
        // 5-minute cache writes.
        cost: {
            promptTextTokens: perMillion(8),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(10),
            completionTextTokens: perMillion(40),
        },
        title: "Claude Fable 5.2",
        description:
            "Apply frontier reasoning to demanding projects that require extended planning and tool use.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20,
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "anthropic/claude-fable-5.1": {
        supportedParameters: CHAT_PARAMETERS.bedrockClaudeNoForcedTools,
        aliases: [],
        provider: "anthropic",
        publisher: "Anthropic",
        category: "text",
        addedDate: new Date("2026-09-01").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Anthropic global standard rates; 5-minute cache writes.
            promptTextTokens: perMillion(10),
            promptCachedTokens: perMillion(0.25),
            promptCacheWriteTokens: perMillion(12.5),
            completionTextTokens: perMillion(50),
        },
        title: "Claude Fable 5.1",
        description:
            "Use frontier reasoning for complex coding tasks that need sustained analysis and repeated tool calls.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 20, // Preserve the image limit across both providers.
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "perplexity/sonar": {
        supportedParameters: CHAT_PARAMETERS.sonar,
        aliases: [
            "sonar",
            "perplexity-high",
            "perplexity-deep",
            "sonar-deep",
            "perplexity-fast",
            // Sonar Pro and Reasoning Pro retired with the Sonar API on
            // 2026-09-27; the Agent API serves only Sonar.
            "perplexity/sonar-pro",
            "sonar-pro",
            "perplexity-pro",
            "perplexity",
            "perplexity/sonar-reasoning-pro",
            "sonar-reasoning",
            "sonar-reasoning-pro",
            "perplexity-reasoning",
        ],
        provider: "perplexity",
        publisher: "Perplexity",
        category: "text",
        addedDate: new Date("2025-11-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        billing: PERPLEXITY_WEB_SEARCH_BILLING,
        cost: {
            // Agent API rates (2026-09-23). Search results count as input.
            promptTextTokens: perMillion(0.25),
            promptCachedTokens: perMillion(0.0625),
            promptCacheWriteTokens: perMillion(0.25),
            completionTextTokens: perMillion(2.5),
        },
        title: "Sonar Fast Search",
        description:
            "Search the web and get a brief answer with sources you can follow.",
        // Sonar is text-only — verified empirically (image input is ignored,
        // no image tokens billed). Do not add "image".
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: false,
        // The Agent API answers json_object with an empty object; json_schema
        // works.
        supportsJsonMode: false,
        search: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "moonshotai/kimi-k2.6": {
        supportedParameters: CHAT_PARAMETERS.azureOpenReasoning,
        aliases: [
            "kimi-k2.6",
            "kimi-k2p6",
            "kimi-reasoning",
            "kimi-large",
            "kimi-thinking",
            "kimi",
        ],
        provider: "azure",
        publisher: "Moonshot AI",
        category: "text",
        addedDate: new Date("2026-04-22").getTime(),
        // Azure model catalog and retirement schedule (Preview).
        // Provider retires this route on 2027-04-16.
        priceMultiplier: 0.75,
        paidOnly: false,
        // Azure Global Standard "K2.6 Thinking" meters (2026-09-23).
        cost: {
            promptTextTokens: perMillion(0.95),
            promptCachedTokens: perMillion(0.16),
            promptImageTokens: perMillion(0.95),
            completionTextTokens: perMillion(4.0),
        },
        title: "Kimi K2.6",
        description:
            "Investigate multi-step questions about text and images with tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 30,
        tools: true,
        reasoning: true,
        contextLength: 262000,
        isSpecialized: false,
    },
    "moonshotai/kimi-k2.7-code": {
        supportedParameters: CHAT_PARAMETERS.openRouterKimiMoonshot,
        aliases: ["kimi-k2.7-code", "kimi-k2.7", "kimi-k2p7", "kimi-code"],
        provider: "openrouter",
        publisher: "Moonshot AI",
        category: "text",
        addedDate: new Date("2026-06-12").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter Inceptron int4 rates (2026-12-03), including the
            // account's 5.5% credit-purchase fee. Same int4 checkpoint as
            // Moonshot's own endpoint; no separate cache-write rate.
            promptTextTokens: perMillion(0.63) * 1.055,
            promptCachedTokens: perMillion(0.15) * 1.055,
            promptCacheWriteTokens: perMillion(0.63) * 1.055,
            promptImageTokens: perMillion(0.63) * 1.055,
            completionTextTokens: perMillion(3.5) * 1.055,
        },
        title: "Kimi K2.7 Code",
        description:
            "Plan a code change, reason through it, and edit the code step by step.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 30,
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "moonshotai/kimi-k3.1-pro": {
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
    },
    "moonshotai/kimi-k3.2-flash": {
        supportedParameters: CHAT_PARAMETERS.vercelReasoningSampled,
        aliases: [],
        provider: "vercel",
        publisher: "Moonshot AI",
        category: "text",
        addedDate: new Date("2026-12-25").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Vercel AI Gateway list rates (2026-12-25), no gateway fee; cache
        // writes and image input bill at the input rate.
        // https://ai-gateway.vercel.sh/v1/models/moonshotai/kimi-k3.2-flash/endpoints
        cost: {
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.006),
            promptCacheWriteTokens: perMillion(0.3),
            promptImageTokens: perMillion(0.3),
            completionTextTokens: perMillion(1.2),
        },
        title: "Kimi K3.2 Flash",
        description:
            "Run high-volume or latency-sensitive coding and agent tasks at low cost, with screenshots, tools and reasoning that is always on.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "moonshotai/kimi-k3": {
        supportedParameters: CHAT_PARAMETERS.bedrockKimi,
        aliases: ["kimi-k3"],
        provider: "azure",
        publisher: "Moonshot AI",
        category: "text",
        addedDate: new Date("2026-07-18").getTime(),
        paidOnly: false,
        // Azure startup credits pay this route; users pay 75% of list price.
        priceMultiplier: 0.75,
        // Azure Foundry Baseten Global Standard rates, checked 2026-12-09.
        cost: {
            promptTextTokens: perMillion(3),
            promptCachedTokens: perMillion(0.3),
            // Azure reports image input separately (see kimi-k3.1-pro below);
            // it bills at the input rate.
            promptImageTokens: perMillion(3),
            completionTextTokens: perMillion(15),
        },
        title: "Kimi K3",
        description:
            "Work through programming tasks with images, code, and external tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "moonshotai/kimi-k3.1-pro-highspeed": {
        supportedParameters: CHAT_PARAMETERS.vercelKimiK31,
        aliases: [],
        provider: "fireworks",
        publisher: "Moonshot AI",
        category: "text",
        addedDate: new Date("2026-10-23").getTime(),
        paidOnly: true,
        // Users pay 75% of the Fireworks Ultra-fast rate.
        priceMultiplier: 0.75,
        // Fireworks Kimi K3.1 Pro Ultra-fast rates (2026-12-13), no cache-write
        // fee. https://docs.fireworks.ai/serverless/pricing
        // Cache writes come only from the Vercel fallback; bill them at input.
        cost: {
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(0.5),
            promptCacheWriteTokens: perMillion(5),
            completionTextTokens: perMillion(25),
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
    },
    "tencent/hy4.1-flash": {
        supportedParameters: CHAT_PARAMETERS.fireworksHyFlash,
        aliases: [],
        provider: "fireworks",
        publisher: "Tencent",
        category: "text",
        addedDate: new Date("2026-12-28").getTime(),
        paidOnly: false,
        priceMultiplier: 1,
        cost: {
            // Fireworks list rates, checked 2026-12-28.
            // https://fireworks.ai/models/fireworks/hy4p1-flash
            promptTextTokens: perMillion(0.07),
            promptCachedTokens: perMillion(0.003),
            completionTextTokens: perMillion(0.281),
        },
        title: "Hy4.1 Flash",
        description:
            "Turn a brief into slides, documents, spreadsheets or a working frontend at low cost, with images as input.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 524288,
        isSpecialized: false,
    },
    "tencent/hy4-flash": {
        supportedParameters: CHAT_PARAMETERS.fireworksHyFlash,
        aliases: [],
        provider: "fireworks",
        publisher: "Tencent",
        category: "text",
        addedDate: new Date("2026-11-16").getTime(),
        paidOnly: false,
        priceMultiplier: 1,
        cost: {
            // Fireworks list rates, checked 2026-11-25.
            promptTextTokens: perMillion(0.07),
            promptCachedTokens: perMillion(0.003),
            completionTextTokens: perMillion(0.281),
        },
        title: "Hy4 Flash",
        description:
            "Work on large coding tasks at low cost with images alongside the code.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 524288,
        isSpecialized: false,
    },
    "tencent/hy4": {
        supportedParameters: CHAT_PARAMETERS.openRouterHy4,
        // OpenRouter removed Hy4 Preview; keep its ID callable.
        aliases: ["tencent/hy4-preview"],
        provider: "openrouter",
        publisher: "Tencent",
        category: "text",
        addedDate: new Date("2026-12-11").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter Tencent (fp4) rates at Tencent's 50% launch discount
            // (2026-12-11), plus the 5.5% OpenRouter credit fee. The discount
            // ends 2026-12-31 23:59:59 Beijing time (15:59:59 UTC).
            promptTextTokens: perMillion(0.417) * 1.055,
            promptCachedTokens: perMillion(0.021) * 1.055,
            completionTextTokens: perMillion(1.2505) * 1.055,
        },
        title: "Hy4",
        description:
            "Plan software changes and call tools at each stage of a coding task, with screenshots and diagrams as input.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "tencent/hy3": {
        supportedParameters: CHAT_PARAMETERS.openRouterHy3,
        aliases: [],
        provider: "openrouter",
        publisher: "Tencent",
        category: "text",
        addedDate: new Date("2026-09-13").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Tencent FP8's higher time-of-day rate, plus the 5.5% credit fee.
            promptTextTokens: perMillion(0.132) * 1.055,
            promptCachedTokens: perMillion(0.033) * 1.055,
            completionTextTokens: perMillion(0.528) * 1.055,
        },
        title: "Hy3",
        description:
            "Carry out a written task step by step using external tools.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "inclusionai/ling-3.2-flash": {
        supportedParameters: CHAT_PARAMETERS.deepinfraLing32,
        aliases: [],
        provider: "deepinfra",
        publisher: "inclusionAI",
        category: "text",
        addedDate: new Date("2026-11-27").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra list rates (2026-12-24).
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.06),
            completionTextTokens: perMillion(0.9),
        },
        title: "Ling 3.2 Flash",
        description: "Long-context agentic work over text and images",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "inclusionai/ling-3.2-air": {
        supportedParameters: CHAT_PARAMETERS.openRouterLing32,
        aliases: [],
        provider: "openrouter",
        publisher: "inclusionAI",
        category: "text",
        addedDate: new Date("2026-11-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter list rates (2026-11-30) for the Featherless FP8
            // endpoint, including the mandatory 5.5% OpenRouter credit fee.
            promptTextTokens: perMillion(0.5) * 1.055,
            promptCachedTokens: perMillion(0.05) * 1.055,
            completionTextTokens: perMillion(1) * 1.055,
        },
        title: "Ling 3.2 Air",
        description:
            "Efficient reasoning and document understanding over text and images",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "inclusionai/lingsante-3.1-air-vl": {
        supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
        aliases: [],
        provider: "deepinfra",
        publisher: "inclusionAI",
        category: "text",
        addedDate: new Date("2026-12-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra direct token rates (2026-12-10); image input uses the
            // same provider prompt total as text.
            promptTextTokens: perMillion(0.12),
            promptCachedTokens: perMillion(0.024),
            promptImageTokens: perMillion(0.12),
            completionTextTokens: perMillion(0.36),
        },
        title: "LingSante 3.1 Air VL",
        description:
            "Read medical text and images such as scans, skin photos and lab reports. A research model, not a medical device: have qualified professionals review its output.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 16,
        tools: true,
        reasoning: true,
        contextLength: 131072,
        isSpecialized: true,
    },
    "inclusionai/ling-3.1-flash": {
        supportedParameters: CHAT_PARAMETERS.openRouterLing31,
        aliases: [],
        provider: "novita",
        perUserRpm: 8,
        publisher: "inclusionAI",
        category: "text",
        addedDate: new Date("2026-10-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Novita's paid rate since its free launch promotion ended
            // (2026-10-13 16:00 UTC).
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.06),
            completionTextTokens: perMillion(0.9),
        },
        title: "Ling 3.1 Flash",
        description:
            "Analyze long passages and use tools to act on what you find.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "inclusionai/ling-3.0-flash-vl": {
        supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
        aliases: [],
        provider: "deepinfra",
        publisher: "inclusionAI",
        category: "text",
        addedDate: new Date("2026-09-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra's direct token rates. Image and video input are
            // tokenized into the same provider prompt total.
            promptTextTokens: perMillion(0.06),
            promptCachedTokens: perMillion(0.012),
            promptImageTokens: perMillion(0.06),
            promptVideoTokens: perMillion(0.06),
            completionTextTokens: perMillion(0.18),
        },
        title: "Ling 3.0 Flash VL",
        description:
            "Inspect images or video clips and call tools based on what they show.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxReferenceVideos: 10,
        tools: true,
        contextLength: 131072,
        isSpecialized: false,
    },
    "reflection/beam-1.0": {
        supportedParameters: CHAT_PARAMETERS.vercelGlm54,
        aliases: [],
        provider: "vercel",
        publisher: "Reflection",
        category: "text",
        addedDate: new Date("2026-12-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Vercel AI Gateway's Reflection endpoint list rates (2026-12-06):
            // $0.125/M input, $0.015/M cache read, $0.40/M output. The Vercel
            // gateway adds no credit fee.
            promptTextTokens: perMillion(0.125),
            promptCachedTokens: perMillion(0.015),
            completionTextTokens: perMillion(0.4),
        },
        title: "Beam 1.0",
        description:
            "Reason through coding and long-horizon agent work with a 1M-token context.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "upstage/solar-mini-4-5": {
        supportedParameters: CHAT_PARAMETERS.solarMini45,
        aliases: [],
        provider: "openrouter",
        publisher: "Upstage",
        category: "text",
        addedDate: new Date("2026-12-04").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // OpenRouter's 70%-off rates as of December 16, including the 5.5%
        // credit fee. Settlement uses the actual provider receipt.
        cost: {
            promptTextTokens: perMillion(0.03) * 1.055,
            promptCachedTokens: perMillion(0.003) * 1.055,
            completionTextTokens: perMillion(0.12) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Solar Mini 4.5",
        description:
            "Compact reasoning for coding and long documents, with tool calling and structured output.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 524288,
        maxCompletionTokens: 131072,
        isSpecialized: false,
    },
    "thinkingmachines/inkling-2-mini": {
        supportedParameters: CHAT_PARAMETERS.inkling2,
        aliases: [],
        provider: "openrouter",
        publisher: "Thinking Machines",
        category: "text",
        addedDate: new Date("2026-11-20").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // OpenRouter PrimeIntellect FP4 standard rates (2026-12-11) plus 5.5%
        // credit fee. Use the upstream cost receipt for the actual serving route.
        cost: {
            promptTextTokens: perMillion(0.06) * 1.055,
            promptCachedTokens: perMillion(0.012) * 1.055,
            completionTextTokens: perMillion(0.24) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Inkling 2 Mini",
        description:
            "A compact 26.4B-parameter multimodal mixture-of-experts model with 3.4B active parameters and repeated transformer layers. Supports code generation, tool calling, RAG and image-grounded dialogue across a one-million-token context.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "thinkingmachines/inkling-2-small": {
        supportedParameters: CHAT_PARAMETERS.inkling2,
        aliases: [],
        provider: "openrouter",
        publisher: "Thinking Machines",
        category: "text",
        addedDate: new Date("2026-12-07").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // OpenRouter PrimeIntellect FP4 standard rates plus 5.5% credit fee.
        // Use the upstream cost receipt for the actual serving route.
        cost: {
            promptTextTokens: perMillion(0.15) * 1.055,
            promptCachedTokens: perMillion(0.03) * 1.055,
            completionTextTokens: perMillion(0.5) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Inkling 2 Small",
        description:
            "A 594B-parameter multimodal mixture-of-experts model with 17B active parameters. Handles coding, tool calling, structured output and image-grounded reasoning with controllable effort across a one-million-token context.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "thinkingmachines/inkling-small": {
        supportedParameters: CHAT_PARAMETERS.inklingSmall,
        aliases: ["inkling-small", "inkling-small-20260730", "inkling"],
        provider: "vercel",
        publisher: "Thinking Machines",
        category: "text",
        addedDate: new Date("2026-08-01").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Thinking Machines' rates on Vercel AI Gateway (2026-12-24).
            // Image and audio inputs are tokenized into promptTextTokens; no
            // separate usage is reported or billed for either modality.
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.06),
            completionTextTokens: perMillion(1.2),
        },
        title: "Inkling Small",
        description:
            "Combine text, images, and recordings to investigate a question or a coding task.",
        inputModalities: ["text", "image", "audio"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "nvidia/nemotron-3-ultra": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
        aliases: [
            "nemotron-3-ultra",
            "nvidia-nemotron-3-ultra",
            "nemotron-3-ultra-550b-a55b",
            "nemotron",
        ],
        provider: "azure",
        publisher: "NVIDIA",
        category: "text",
        addedDate: new Date("2026-07-27").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: {
            // Azure Fireworks Models, Data Zone Standard (Azure retail prices,
            // 2026-11-09): $0.66/$0.13/$2.64 per million.
            promptTextTokens: perMillion(0.66),
            promptCachedTokens: perMillion(0.13),
            completionTextTokens: perMillion(2.64),
        },
        title: "Nemotron 3 Ultra",
        description:
            "Investigate research questions and programming problems across several rounds of tool use.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "nvidia/nemotron-3.5-lightning": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
        aliases: ["nemotron-3.5-lightning"],
        provider: "azure",
        publisher: "NVIDIA",
        category: "text",
        addedDate: new Date("2026-08-19").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        perUserRpm: 60,
        cost: {
            // Azure Fireworks Models, Data Zone Standard (Azure retail prices,
            // 2026-11-09): $0.06/$0.01/$0.22 per million.
            promptTextTokens: perMillion(0.06),
            promptCachedTokens: perMillion(0.01),
            completionTextTokens: perMillion(0.22),
        },
        title: "Nemotron 3.5 Lightning",
        description:
            "Process a high volume of text requests quickly with tool calls and structured results.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    // Classic API (text.pollinations.ai) only, with reasoning off, on
    // Fireworks direct. No per-user RPM limit, because every Classic request
    // arrives as one user
    "nvidia/nemotron-3.5-lightning:classic": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
        aliases: [],
        hidden: true,
        // polli@pollinations.ai, which owns the Classic API's key
        ownerUserId: "LJVtOPiUl0C4uRku8kL8prpp95m8jLnt",
        provider: "fireworks",
        publisher: "NVIDIA",
        category: "text",
        addedDate: new Date("2026-12-18").getTime(),
        paidOnly: false,
        priceMultiplier: 1,
        cost: {
            // Fireworks Standard rates (2026-12-23).
            // https://docs.fireworks.ai/serverless/pricing
            promptTextTokens: perMillion(0.05),
            promptCachedTokens: perMillion(0.01),
            completionTextTokens: perMillion(0.2),
        },
        title: "Nemotron 3.5 Lightning (Classic)",
        description: "Answer free Classic API requests.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "nvidia/nemotron-3.5-super-vl": {
        supportedParameters: CHAT_PARAMETERS.openRouterNemotronSuperVl,
        aliases: [],
        provider: "deepinfra",
        publisher: "NVIDIA",
        category: "text",
        addedDate: new Date("2026-10-15").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra direct fp4 list rates (2026-10-23). No gateway fee.
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.02),
            completionTextTokens: perMillion(0.5),
        },
        title: "Nemotron 3.5 Super VL",
        description:
            "Extract structured results from images and text for other software to use.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "xiaomi/mimo-v2.6-flash": {
        supportedParameters: CHAT_PARAMETERS.mimo,
        aliases: [],
        provider: "novita",
        publisher: "Xiaomi",
        category: "text",
        addedDate: new Date("2026-09-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Novita direct (2026-10-10): base rates without OpenRouter's 5.5% fee.
        cost: {
            promptTextTokens: perMillion(0.14),
            promptCachedTokens: perMillion(0.0028),
            // Novita reports image tokens as prompt tokens; bill them at the input rate.
            promptImageTokens: perMillion(0.14),
            completionTextTokens: perMillion(0.28),
        },
        title: "MiMo V2.6 Flash",
        description:
            "Get quick feedback on images and code during an interactive programming session.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "xiaomi/mimo-v2.6-pro": {
        supportedParameters: CHAT_PARAMETERS.mimo,
        aliases: [],
        provider: "novita",
        publisher: "Xiaomi",
        category: "text",
        addedDate: new Date("2026-09-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Novita direct (2026-10-10): base rates without OpenRouter's 5.5% fee.
        cost: {
            promptTextTokens: perMillion(0.435),
            promptCachedTokens: perMillion(0.0036),
            // Novita reports image tokens as prompt tokens; bill them at the input rate.
            promptImageTokens: perMillion(0.435),
            completionTextTokens: perMillion(0.87),
        },
        title: "MiMo V2.6 Pro",
        description:
            "Review a large codebase alongside screenshots to reason through possible changes.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "google/gemini-3.1-pro-preview": {
        supportedParameters: CHAT_PARAMETERS.vertexGemini3,
        aliases: ["gemini-3.1-pro", "gemini-2.5-pro", "gemini-large"],
        provider: "google",
        publisher: "Google",
        category: "text",
        addedDate: new Date("2025-11-19").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(2.0),
            promptCachedTokens: perMillion(0.2),
            promptCacheWriteTokens: perMillion(2.0),
            promptAudioTokens: perMillion(2.0),
            promptImageTokens: perMillion(2.0),
            promptVideoTokens: perMillion(2.0),
            completionTextTokens: perMillion(12.0),
        },
        // Vertex reprices the whole request above 200K prompt tokens; its single
        // input price covers text, image, audio and video.
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(4.0),
                    promptCachedTokens: perMillion(0.4),
                    promptCacheWriteTokens: perMillion(4.0),
                    promptAudioTokens: perMillion(4.0),
                    promptImageTokens: perMillion(4.0),
                    promptVideoTokens: perMillion(4.0),
                    completionTextTokens: perMillion(18.0),
                },
            },
            longContextAbove(200_000),
            {
                long_context: {
                    label: "Long context (>200K)",
                    description:
                        "More than 200,000 prompt tokens; text, cached, cache-write, image, audio, video, and output rates increase.",
                },
            },
            "≤200K context",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤200K",
                        "long_context": ">200K",
                    },
                },
            ],
        ),
        billing: withVertexCacheStorage(GEMINI_3_SEARCH_BILLING, 4.5),
        title: "Gemini 3.1 Pro Preview",
        description:
            "Investigate detailed questions using long documents, images, and videos together.",
        inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 3600, // Gemini API image-understanding file limit.
        maxReferenceVideos: 10, // Gemini API video-understanding upload limit.
        tools: true,
        reasoning: true,
        search: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "subquadratic/subq-savant-1.4": {
        supportedParameters: CHAT_PARAMETERS.vercelReasoningSampled,
        aliases: [],
        provider: "vercel",
        publisher: "Subquadratic",
        category: "text",
        addedDate: new Date("2026-12-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Vercel AI Gateway rates (2026-12-23), with no added fee: a 50%
            // promotion with no published end date; list is double.
            promptTextTokens: perMillion(0.05),
            promptCachedTokens: perMillion(0.005),
            completionTextTokens: perMillion(0.25),
        },
        title: "SubQ Savant 1.4",
        description:
            "Long-context reasoning over documents, code, and images, with tool calling.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 4194304,
        isSpecialized: false,
    },
    "amazon/ergo-1.0": {
        supportedParameters: CHAT_PARAMETERS.bedrockErgo,
        aliases: [],
        provider: "aws",
        publisher: "Amazon",
        category: "text",
        addedDate: new Date("2026-12-01").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // AWS Bedrock global cross-region Standard rates (Amazon Ergo-1.0
            // model card, 2026-12-01). Billed directly by AWS, so no OpenRouter fee.
            promptTextTokens: perMillion(1),
            promptCachedTokens: perMillion(0.03),
            promptCacheWriteTokens: perMillion(1.25),
            completionTextTokens: perMillion(3),
        },
        title: "Ergo",
        description:
            "Agentic software development and tool use with summarized reasoning.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "amazon/nova-micro-v1": {
        supportedParameters: CHAT_PARAMETERS.nova,
        aliases: ["amazon-nova-micro", "nova-micro", "nova-fast"],
        provider: "aws",
        publisher: "Amazon",
        category: "text",
        addedDate: new Date("2025-10-07").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.035),
            // Bedrock Nova prompt caching: writes are free ($0 SKU), reads
            // bill at 25% of input (AWS Price List API, verified 2026-07-05).
            promptCachedTokens: perMillion(0.00875),
            promptCacheWriteTokens: perMillion(0),
            completionTextTokens: perMillion(0.14),
        },
        title: "Nova Micro",
        description:
            "Extract a name or summarize a short message with a quick text response.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 128000,
        isSpecialized: false,
    },
    "amazon/nova-2-lite-v1": {
        supportedParameters: CHAT_PARAMETERS.nova,
        aliases: ["nova-2-lite", "amazon-nova-2-lite", "nova-2", "nova"],
        provider: "aws",
        publisher: "Amazon",
        category: "text",
        addedDate: new Date("2026-03-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(0.33),
            // Bedrock Nova prompt caching: writes are free ($0 SKU), reads
            // bill at 25% of input (AWS Price List API, verified 2026-07-05).
            promptCachedTokens: perMillion(0.0825),
            promptCacheWriteTokens: perMillion(0),
            completionTextTokens: perMillion(2.75),
        },
        title: "Nova 2 Lite",
        description:
            "Analyze long documents at low cost or ask questions about images and videos.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 5, // Nova 2 Converse accepts at most 5 inline images per request (AWS Nova 2 user guide, multimodal limits).
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "z-ai/glm-5.2": {
        supportedParameters: CHAT_PARAMETERS.openRouterGlmFlashx,
        aliases: ["glm-5.2", "glm-5p2", "glm"],
        provider: "deepinfra",
        publisher: "Z.ai",
        category: "text",
        addedDate: new Date("2026-01-06").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra FP4 standard tier, 25% discount with no announced end date.
            promptTextTokens: perMillion(0.5625),
            promptCachedTokens: perMillion(0.105),
            completionTextTokens: perMillion(1.8),
        },
        billing: {
            resolveTotalCost: reportedTextCost(1, "deepinfra"),
        },
        title: "GLM-5.2",
        description:
            "Analyze long documents and call tools with a model whose weights are publicly available.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "z-ai/glm-5.4": {
        supportedParameters: CHAT_PARAMETERS.vercelGlm54,
        aliases: [],
        provider: "vercel",
        publisher: "Z.ai",
        category: "text",
        addedDate: new Date("2026-12-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Vercel's Baseten rates, verified 2026-12-23. The price stays on them
        // when OpenRouter serves.
        cost: {
            promptTextTokens: perMillion(1.4),
            promptCachedTokens: perMillion(0.18),
            completionTextTokens: perMillion(4.4),
        },
        billing: {
            resolveTotalCost: reportedTextCost(1, "vercel"),
            priceFromUsage: true,
        },
        title: "GLM-5.4",
        description:
            "Multimodal reasoning model for coding, visual understanding and agent workflows.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        maxCompletionTokens: 262144,
        isSpecialized: false,
    },
    "z-ai/glm-5.3": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoningNoPrediction,
        aliases: ["glm-5.3"],
        provider: "azure",
        publisher: "Z.ai",
        category: "text",
        addedDate: new Date("2026-08-19").getTime(),
        paidOnly: false,
        // Azure startup credits pay this route; users pay 75% of list price.
        priceMultiplier: 0.75,
        // Azure Foundry Baseten Global Standard rates, checked 2026-12-09.
        cost: {
            promptTextTokens: perMillion(1.4),
            promptCachedTokens: perMillion(0.14),
            completionTextTokens: perMillion(4.4),
        },
        title: "GLM-5.3",
        description:
            "Work through extended software engineering tasks with a model that reasons before every answer.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "z-ai/glm-5.3-flash": {
        supportedParameters: CHAT_PARAMETERS.azureGlmFlash,
        aliases: [],
        provider: "azure",
        publisher: "Z.ai",
        category: "text",
        addedDate: new Date("2026-08-27").getTime(),
        paidOnly: false,
        // Azure startup credits pay this route; users pay 75% of list price.
        priceMultiplier: 0.75,
        // Azure Foundry Baseten Global Standard rates, checked 2026-12-09.
        cost: {
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.03),
            promptImageTokens: perMillion(0.15),
            completionTextTokens: perMillion(0.5),
        },
        title: "GLM-5.3-Flash",
        description:
            "Analyze images alongside long documents at low cost, with room for a million tokens.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "z-ai/glm-5.3-flashx": {
        supportedParameters: CHAT_PARAMETERS.openRouterGlmFlashx,
        aliases: [],
        provider: "vercel",
        publisher: "Z.ai",
        category: "text",
        addedDate: new Date("2026-09-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Z.ai's rates on Vercel AI Gateway (2026-12-24). Image inputs are
            // tokenized into promptTextTokens; no separate usage is reported.
            promptTextTokens: perMillion(0.37),
            promptCachedTokens: perMillion(0.075),
            completionTextTokens: perMillion(1.25),
        },
        title: "GLM-5.3-FlashX",
        description:
            "Get quick answers to questions that combine images with long documents or code.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "meta/llama-3.3-70b-instruct": {
        supportedParameters: CHAT_PARAMETERS.azureOpenModels,
        aliases: [
            "llama-3.3",
            "llama-3.3-70b",
            "llama-v3p3-70b-instruct",
            "llama",
        ],
        provider: "azure",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-05-01").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.71),
            completionTextTokens: perMillion(0.71),
        },
        title: "Llama 3.3 70B",
        description:
            "Discuss a written passage, follow up with questions, or ask for a summary.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 131072,
        isSpecialized: false,
    },
    "meta/llama-4-maverick": {
        supportedParameters: CHAT_PARAMETERS.azureOpenModels,
        aliases: [
            "llama-4",
            "llama-4-maverick",
            "llama-maverick-17b",
            "llama-4-maverick-17b-128e-instruct-fp8",
            "llama-maverick",
        ],
        provider: "azure",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-05-04").getTime(),
        priceMultiplier: 0.75,
        cost: {
            promptTextTokens: perMillion(0.25),
            completionTextTokens: perMillion(1.0),
        },
        title: "Llama 4 Maverick",
        description:
            "Ask about images alongside a long document or conversation.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 1048576,
        isSpecialized: false,
        paidOnly: false,
    },
    "meta/llama-4-scout": {
        supportedParameters: CHAT_PARAMETERS.llamaScout,
        aliases: [
            "llama-4-scout",
            "llama-scout-17b",
            "llama-4-scout-17b-16e-instruct",
            "llama-scout",
        ],
        provider: "vercel",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-05-04").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // Vercel AI Gateway pinned to DeepInfra, verified 2026-09-15.
            promptTextTokens: perMillion(0.1),
            promptImageTokens: perMillion(0.1),
            completionTextTokens: perMillion(0.3),
        },
        title: "Llama 4 Scout",
        description:
            "Analyze text and images within 128K tokens, without tool calling or structured output.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10, // Pollinations cap.
        tools: false,
        supportsStructuredOutput: false,
        maxCompletionTokens: 16384,
        contextLength: 131072,
        isSpecialized: false,
    },
    "minimax/minimax-m2.7": {
        supportedParameters: CHAT_PARAMETERS.openRouterMinimax27,
        aliases: [
            "minimax-m2p7",
            "minimax-m2.5",
            "minimax-m2p5",
            "minimax-m2.7",
        ],
        provider: "openrouter",
        publisher: "MiniMax",
        category: "text",
        addedDate: new Date("2026-01-06").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter Groq rates, including the 5.5% credit fee.
            promptTextTokens: perMillion(0.6) * 1.055,
            completionTextTokens: perMillion(1.8) * 1.055,
        },
        title: "MiniMax M2.7",
        description:
            "Debug and refactor code across programming languages, with low-cost tool use for multistep tasks.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 196608,
        isSpecialized: false,
    },
    "minimax/minimax-m4": {
        supportedParameters: CHAT_PARAMETERS.vercelReasoningSampled,
        aliases: ["minimax-m4"],
        provider: "fireworks",
        publisher: "MiniMax",
        category: "text",
        addedDate: new Date("2026-12-03").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Fireworks Standard and Vercel AI Gateway share these rates (2026-12-29).
            promptTextTokens: perMillion(0.8),
            promptCachedTokens: perMillion(0.05),
            completionTextTokens: perMillion(3.1),
        },
        title: "MiniMax M4",
        description:
            "Long-horizon coding across large codebases, with adjustable reasoning and image input.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "minimax/minimax-m3": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
        aliases: ["minimax-m3", "minimax3", "minimax-3", "minimax"],
        provider: "fireworks",
        publisher: "MiniMax",
        category: "text",
        addedDate: new Date("2026-06-02").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 60,
        cost: {
            // Fireworks accounts/fireworks/models/minimax-m3 rates (2026-06-14):
            // prompt $0.30/M, completion $1.20/M, cache read $0.06/M.
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.06),
            completionTextTokens: perMillion(1.2),
        },
        title: "MiniMax M3",
        description:
            "Work on a coding project with room for many files and follow-up instructions at once.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 30, // Fireworks vision hard limit.
        tools: true,
        reasoning: true,
        contextLength: 524288,
        isSpecialized: false,
    },
    "minimax/minimax-m3.1-flash": {
        supportedParameters: CHAT_PARAMETERS.fireworksReasoning,
        aliases: [],
        provider: "fireworks",
        publisher: "MiniMax",
        category: "text",
        addedDate: new Date("2026-10-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Fireworks standard serverless rates (2026-10-23).
        cost: {
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.015),
            completionTextTokens: perMillion(0.6),
        },
        title: "MiniMax M3.1 Flash",
        description:
            "Combine images, tools, and large amounts of code in a single programming task.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "meta/muse-ember": {
        supportedParameters: CHAT_PARAMETERS.museSpark,
        aliases: [],
        provider: "vercel",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-11-09").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // The Vercel quote has no separate charge for fallback cache writes.
        cost: {
            promptTextTokens: perMillion(0.1),
            promptCachedTokens: perMillion(0.004),
            promptCacheWriteTokens: 0,
            completionTextTokens: perMillion(0.5),
        },
        title: "Muse Ember",
        description:
            "Multimodal agent model with a 1M-token context, implicit prompt caching and tool use",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "meta/muse-ember-1.1": {
        supportedParameters: CHAT_PARAMETERS.vercelMuseWonder,
        aliases: [],
        provider: "vercel",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-12-18").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Vercel AI Gateway list rates with no gateway fee (2026-12-18). Only
        // cache reads are priced; cache writes bill at no charge.
        cost: {
            promptTextTokens: perMillion(0.07),
            promptCachedTokens: perMillion(0.002),
            promptCacheWriteTokens: 0,
            completionTextTokens: perMillion(0.35),
        },
        title: "Muse Ember 1.1",
        description:
            "Run high-volume coding subtasks, routing and document analysis with tool calls and images across a 1M-token context",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "meta/muse-glimmer-30b": {
        supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
        aliases: ["muse-glimmer"],
        provider: "deepinfra",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-08-14").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // DeepInfra rates (2026-09-23).
            promptTextTokens: perMillion(0.3),
            promptCachedTokens: perMillion(0.04),
            promptImageTokens: perMillion(0.3),
            completionTextTokens: perMillion(1.2),
        },
        title: "Muse Glimmer 30B",
        description:
            "Interpret text or images and try another approach when a tool call fails.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 30,
        tools: true,
        reasoning: true,
        contextLength: 131072,
        isSpecialized: false,
    },
    "meta/muse-spark-1.2": {
        supportedParameters: CHAT_PARAMETERS.museSpark,
        aliases: [
            "muse-spark-1.1",
            "muse-spark",
            "spark",
            "spark-1.1",
            "muse-spark-1.2",
        ],
        provider: "vercel",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-08-14").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(1.25),
            promptCachedTokens: perMillion(0.15),
            completionTextTokens: perMillion(4.25),
        },
        title: "Muse Spark 1.2",
        description:
            "Plan code changes and use tools across projects with many files.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "meta/muse-spark-1.3": {
        supportedParameters: CHAT_PARAMETERS.museSpark,
        aliases: [],
        provider: "vercel",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-10-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Vercel AI Gateway Meta route, verified 2026-10-23.
            promptTextTokens: perMillion(1.25),
            promptCachedTokens: perMillion(0.15),
            completionTextTokens: perMillion(4.25),
        },
        title: "Muse Spark 1.3",
        description:
            "Carry out a multi-step coding task using text, images, and tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "meta/muse-spark-open": {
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
    },
    "meta/muse-wonder-1.0": {
        supportedParameters: CHAT_PARAMETERS.vercelMuseWonder,
        aliases: [],
        provider: "vercel",
        publisher: "Meta",
        category: "text",
        addedDate: new Date("2026-10-12").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Vercel AI Gateway catalog rates (2026-12-24); Meta is its only host.
        cost: {
            promptTextTokens: perMillion(4),
            promptCachedTokens: perMillion(0.2),
            promptImageTokens: perMillion(4),
            completionTextTokens: perMillion(20),
        },
        title: "Muse Wonder 1.0",
        description:
            "Guide a long-running coding task with images alongside a large codebase.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
    "mistralai/mistral-large-4": {
        supportedParameters: CHAT_PARAMETERS.mistralLarge4,
        aliases: [],
        provider: "azure",
        publisher: "Mistral",
        category: "text",
        addedDate: new Date("2026-10-06").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: {
            // Azure Foundry Global Standard rates for mistral-large-4-latest,
            // from the Foundry model page (2026-11-11). Matches Mistral's direct
            // standard rate. DataZone deployments cost more.
            promptTextTokens: perMillion(0.7),
            promptCachedTokens: perMillion(0.07),
            completionTextTokens: perMillion(2.1),
        },
        title: "Mistral Large 4",
        description:
            "Combine images, code, and long documents to reason through a task and call tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 524288,
        isSpecialized: false,
    },
    "mistralai/mistral-large-3": {
        supportedParameters: CHAT_PARAMETERS.azureOpenModels,
        aliases: ["mistral-large-3", "mistral-large"],
        provider: "azure",
        publisher: "Mistral",
        category: "text",
        addedDate: new Date("2026-04-09").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            promptTextTokens: perMillion(0.5),
            promptCachedTokens: perMillion(0.05),
            completionTextTokens: perMillion(1.5),
        },
        title: "Mistral Large 3",
        description:
            "Write and revise text in multiple languages or ask questions about images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 256000,
        isSpecialized: false,
    },
    "qwen/qwen3-coder-next": {
        supportedParameters: CHAT_PARAMETERS.qwenCoderNext,
        aliases: ["qwen3-coder-next", "qwen-coder-large"],
        provider: "openrouter",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-03-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // OpenRouter Parasail BF16 endpoint, verified 2026-08-22.
        cost: {
            promptTextTokens: perMillion(0.12) * 1.055, // per 1M tokens
            promptCachedTokens: perMillion(0.07) * 1.055, // per 1M cached input tokens
            completionTextTokens: perMillion(0.8) * 1.055, // per 1M tokens
        },
        title: "Qwen3 Coder Next",
        description:
            "Generate code from written instructions for demanding programming projects.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "qwen/qwen3.7-plus": {
        supportedParameters: CHAT_PARAMETERS.qwen37,
        aliases: [
            "qwen3.7",
            "qwen3.7-plus",
            "qwen3p7-plus",
            "qwen3.6",
            "qwen3.6-plus",
            "qwen3p6-plus",
            "qwen-large",
        ],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-06-12").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Direct Alibaba (International), limited-time 20% off list, verified
        // 2026-12-23. Implicit cache reads cost 20% of input, explicit 10%.
        cost: {
            promptTextTokens: perMillion(0.32),
            promptCachedTokens: perMillion(0.064),
            promptCacheWriteTokens: perMillion(0.4),
            promptImageTokens: perMillion(0.32),
            completionTextTokens: perMillion(1.28),
        },
        ...defineCostVariants(
            {
                long_context: {
                    promptTextTokens: perMillion(0.96),
                    promptCachedTokens: perMillion(0.192),
                    promptCacheWriteTokens: perMillion(1.2),
                    promptImageTokens: perMillion(0.96),
                    completionTextTokens: perMillion(3.84),
                },
                explicit_cache: { promptCachedTokens: perMillion(0.032) },
                long_context_explicit_cache: {
                    promptTextTokens: perMillion(0.96),
                    promptCachedTokens: perMillion(0.096),
                    promptCacheWriteTokens: perMillion(1.2),
                    promptImageTokens: perMillion(0.96),
                    completionTextTokens: perMillion(3.84),
                },
            },
            (context) => {
                const tier = longContextAbove(256_000)(context);
                if (!context.input?.hasExplicitCacheHit) return tier;
                return tier ? "long_context_explicit_cache" : "explicit_cache";
            },
            {
                long_context: {
                    label: "Long context (>256K)",
                    description:
                        "More than 256,000 prompt tokens; the higher rates apply to the whole request.",
                },
                explicit_cache: {
                    label: "Explicit cache, ≤256K context",
                    description:
                        "Explicit-cache reads cost 10% of input; creation costs 125%.",
                },
                long_context_explicit_cache: {
                    label: "Explicit cache, >256K context",
                    description:
                        ">256K rates with explicit-cache reads at 10% of input.",
                },
            },
            "≤256K context, implicit/no cache",
            [
                {
                    key: "context",
                    label: "Context",
                    unit: "tokens",
                    values: {
                        "": "≤256K",
                        long_context: ">256K",
                        explicit_cache: "≤256K",
                        long_context_explicit_cache: ">256K",
                    },
                },
                {
                    key: "cache",
                    label: "Cache",
                    values: {
                        "": "Default",
                        long_context: "Default",
                        explicit_cache: "Explicit",
                        long_context_explicit_cache: "Explicit",
                    },
                },
            ],
        ),
        title: "Qwen3.7 Plus",
        description:
            "Write code or use tools for everyday tasks involving text and images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3.7-max": {
        supportedParameters: CHAT_PARAMETERS.qwen37,
        aliases: ["qwen-max", "qwen3p7-max", "qwen3.7-max"],
        provider: "openrouter",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-07-18").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(1.475) * 1.055,
            promptCachedTokens: perMillion(0.295) * 1.055,
            promptCacheWriteTokens: perMillion(1.84375) * 1.055,
            completionTextTokens: perMillion(4.425) * 1.055,
        },
        title: "Qwen3.7 Max",
        description:
            "Plan and carry out programming tasks across long stretches of code and documentation.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3.8-2.4t-a95b": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: ["qwen3.8-2.4t-a95b"],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-08-14").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Alibaba Model Studio Singapore rates.
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.25),
            completionTextTokens: perMillion(6),
        },
        cacheVersion: "2026-11-12-a95b-checkpoint",
        title: "Qwen3.8 2.4T A95B",
        description:
            "Use open-weight reasoning for extended coding tasks with tools. For image input, use Qwen3.8 Max.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "qwen/qwen3.8-27b": {
        supportedParameters: CHAT_PARAMETERS.qwen38,
        aliases: ["qwen3.8-27b"],
        provider: "openrouter",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-08-18").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter Chutes FP8 route rates (2026-12-23), including the
            // account's 5.5% credit-purchase fee. OpenRouter publishes one
            // prompt rate and no separate image/video rates.
            promptTextTokens: perMillion(0.075) * 1.055,
            promptCachedTokens: perMillion(0.0204) * 1.055,
            promptImageTokens: perMillion(0.075) * 1.055,
            promptVideoTokens: perMillion(0.075) * 1.055,
            completionTextTokens: perMillion(1.56) * 1.055,
        },
        title: "Qwen3.8 27B",
        description:
            "Analyze images or video alongside code and get structured replies for software to use.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxReferenceVideos: 10,
        tools: true,
        reasoning: true,
        contextLength: 262144,
        isSpecialized: false,
    },
    "qwen/qwen4-35b-a3b": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-12-04").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Alibaba Model Studio international (Singapore) list rates (2026-12-04),
            // USD per 1M tokens. Alibaba lists one input rate, so image input uses it too.
            promptTextTokens: perMillion(0.06),
            promptImageTokens: perMillion(0.06),
            promptCachedTokens: perMillion(0.003),
            promptCacheWriteTokens: perMillion(0.075),
            completionTextTokens: perMillion(0.36),
        },
        title: "Qwen 4 35B A3B",
        description:
            "Long-context coding and reasoning over text and images, with tool calling.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen4-max": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: [],
        provider: "fireworks",
        supportsExplicitPromptCache: false,
        supportsCombinedPenalties: false,
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-11-16").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Fireworks Standard matches Alibaba's input, cache read and output
            // rates. Only the Alibaba and Vercel routes charge for cache writes.
            promptImageTokens: perMillion(1.5),
            promptTextTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.075),
            promptCacheWriteTokens: perMillion(1.875),
            completionTextTokens: perMillion(4.5),
        },
        title: "Qwen 4 Max",
        description:
            "Work across large codebases and use screenshots to reason about programming tasks.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3.8-max": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: ["qwen3.8-max"],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-08-04").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        ...defineCostVariants(
            { explicit_cache: { promptCachedTokens: perMillion(0.17) } },
            ({ input }) =>
                input?.hasExplicitCacheHit ? "explicit_cache" : undefined,
            {
                explicit_cache: {
                    label: "Explicit cache",
                    description:
                        "Direct Alibaba explicit-cache reads cost $0.17 per million tokens.",
                },
            },
            "Implicit/no cache",
            [
                {
                    key: "cache",
                    label: "Cache",
                    values: {
                        "": "Implicit/no cache",
                        explicit_cache: "Explicit",
                    },
                },
            ],
        ),
        cost: {
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.25),
            promptCacheWriteTokens: perMillion(2.5),
            promptImageTokens: perMillion(2),
            promptVideoTokens: perMillion(2),
            completionTextTokens: perMillion(6),
        },
        title: "Qwen3.8 Max",
        description:
            "Plan and carry out code changes using images or video alongside many files.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxReferenceVideos: 10,
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3.8-max-0902": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-09-03").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Alibaba Singapore qwen3.8-max-0902 rates, including implicit cache
        // hits (2026-09-03).
        ...defineCostVariants(
            { explicit_cache: { promptCachedTokens: perMillion(0.17) } },
            ({ input }) =>
                input?.hasExplicitCacheHit ? "explicit_cache" : undefined,
            {
                explicit_cache: {
                    label: "Explicit cache",
                    description:
                        "Direct Alibaba explicit-cache reads cost $0.17 per million tokens.",
                },
            },
            "Implicit/no cache",
            [
                {
                    key: "cache",
                    label: "Cache",
                    values: {
                        "": "Implicit/no cache",
                        explicit_cache: "Explicit",
                    },
                },
            ],
        ),
        cost: {
            promptTextTokens: perMillion(2),
            promptCachedTokens: perMillion(0.25),
            promptCacheWriteTokens: perMillion(2.5),
            promptImageTokens: perMillion(2),
            promptVideoTokens: perMillion(2),
            completionTextTokens: perMillion(6),
        },
        title: "Qwen3.8 Max 0902",
        description:
            "Use a fixed September release for coding tasks that involve tools, images, or video.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxReferenceVideos: 10,
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3.8-flash": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-09-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(0.15),
            promptCachedTokens: perMillion(0.016),
            promptCacheWriteTokens: perMillion(0.2),
            promptImageTokens: perMillion(0.15),
            promptVideoTokens: perMillion(0.15),
            completionTextTokens: perMillion(0.47),
        },
        title: "Qwen3.8 Flash",
        description:
            "Generate unusually long code or text replies from large inputs, with up to 131,000 tokens of output.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxReferenceVideos: 10,
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3.7-flash": {
        supportedParameters: CHAT_PARAMETERS.alibabaQwenReasoning,
        aliases: ["qwen3.7-flash"],
        provider: "alibaba",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-07-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        ...defineCostVariants(
            {
                context_32k: {
                    promptTextTokens: perMillion(0.1),
                    promptCachedTokens: perMillion(0.02),
                    promptCacheWriteTokens: perMillion(0.125),
                    promptImageTokens: perMillion(0.1),
                    promptVideoTokens: perMillion(0.1),
                    completionTextTokens: perMillion(0.4),
                },
                context_256k: {
                    promptTextTokens: perMillion(0.2),
                    promptCachedTokens: perMillion(0.04),
                    promptCacheWriteTokens: perMillion(0.25),
                    promptImageTokens: perMillion(0.2),
                    promptVideoTokens: perMillion(0.2),
                    completionTextTokens: perMillion(0.8),
                },
                explicit_cache: {
                    promptCachedTokens: perMillion(0.003),
                },
                context_32k_explicit_cache: {
                    promptTextTokens: perMillion(0.1),
                    promptCachedTokens: perMillion(0.01),
                    promptCacheWriteTokens: perMillion(0.125),
                    promptImageTokens: perMillion(0.1),
                    promptVideoTokens: perMillion(0.1),
                    completionTextTokens: perMillion(0.4),
                },
                context_256k_explicit_cache: {
                    promptTextTokens: perMillion(0.2),
                    promptCachedTokens: perMillion(0.02),
                    promptCacheWriteTokens: perMillion(0.25),
                    promptImageTokens: perMillion(0.2),
                    promptVideoTokens: perMillion(0.2),
                    completionTextTokens: perMillion(0.8),
                },
            },
            ({ usage, input }) => {
                const promptTokens = totalPromptTokens(usage);
                const tier =
                    promptTokens > 256_000
                        ? "context_256k"
                        : promptTokens > 32_000
                          ? "context_32k"
                          : undefined;
                if (!input?.hasExplicitCacheHit) return tier;
                if (tier === "context_256k") {
                    return "context_256k_explicit_cache";
                }
                if (tier === "context_32k") {
                    return "context_32k_explicit_cache";
                }
                return "explicit_cache";
            },
            {
                context_32k: {
                    label: ">32K context",
                    description:
                        "Direct Alibaba rates above 32,000 prompt tokens; the higher rates apply to the whole request.",
                },
                context_256k: {
                    label: ">256K context",
                    description:
                        "Direct Alibaba rates above 256,000 prompt tokens; the highest rates apply to the whole request.",
                },
                explicit_cache: {
                    label: "Explicit cache, ≤32K context",
                    description:
                        "Direct Alibaba explicit-cache reads cost 10% of input; creation costs 125%.",
                },
                context_32k_explicit_cache: {
                    label: "Explicit cache, >32K context",
                    description:
                        "Direct Alibaba >32K rates with explicit-cache reads at 10% of input.",
                },
                context_256k_explicit_cache: {
                    label: "Explicit cache, >256K context",
                    description:
                        "Direct Alibaba >256K rates with explicit-cache reads at 10% of input.",
                },
            },
            "≤32K context, implicit/no cache",
            [
                {
                    "key": "context",
                    "label": "Context",
                    "unit": "tokens",
                    "values": {
                        "": "≤32K",
                        "context_32k": ">32K–256K",
                        "context_256k": ">256K",
                        "explicit_cache": "≤32K",
                        "context_32k_explicit_cache": ">32K–256K",
                        "context_256k_explicit_cache": ">256K",
                    },
                },
                {
                    "key": "cache",
                    "label": "Cache",
                    "values": {
                        "": "Default",
                        "context_32k": "Default",
                        "context_256k": "Default",
                        "explicit_cache": "Explicit",
                        "context_32k_explicit_cache": "Explicit",
                        "context_256k_explicit_cache": "Explicit",
                    },
                },
            ],
        ),
        cost: {
            promptTextTokens: perMillion(0.03),
            promptCachedTokens: perMillion(0.006),
            promptCacheWriteTokens: perMillion(0.038),
            promptImageTokens: perMillion(0.03),
            promptVideoTokens: perMillion(0.03),
            completionTextTokens: perMillion(0.13),
        },
        title: "Qwen3.7 Flash",
        description:
            "Analyze images and video quickly and at low cost, with support for tool calls.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        maxReferenceImages: 10,
        maxReferenceVideos: 10,
        tools: true,
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "qwen/qwen3-vl-30b-a3b-instruct": {
        supportedParameters: CHAT_PARAMETERS.qwenVl,
        aliases: [
            "qwen3-vl",
            "qwen3-vl-30b-a3b-instruct",
            "qwen3-vl-instruct",
            "qwen3-vl-plus",
            "qwen-vl",
            "qwen-vision",
        ],
        provider: "deepinfra",
        publisher: "Qwen",
        category: "text",
        addedDate: new Date("2026-03-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(0.15),
            completionTextTokens: perMillion(0.6),
        },
        title: "Qwen3 VL 30B A3B Instruct",
        description:
            "Read text in an image, describe a scene, or ask about individual details.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: false,
        contextLength: 131072,
        isSpecialized: false,
    },
    "stepfun/step-5": {
        supportedParameters: CHAT_PARAMETERS.step5,
        // OpenRouter removed Step 5 Preview; keep its ID callable.
        aliases: ["stepfun/step-5-preview"],
        provider: "vercel",
        publisher: "StepFun",
        category: "text",
        addedDate: new Date("2026-11-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptTextTokens: perMillion(1),
            promptCachedTokens: perMillion(0.1),
            completionTextTokens: perMillion(2.7),
        },
        title: "Step 5",
        description:
            "Agentic coding and long-document analysis with image input and tools.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        // Reasoning is mandatory, at low through max effort (default max).
        reasoning: true,
        contextLength: 1000000,
        isSpecialized: false,
    },
    "stepfun/step-3.7-flash": {
        supportedParameters: CHAT_PARAMETERS.deepinfraReasoning,
        aliases: [
            "stepfun-flash",
            "step-3.7-flash",
            "step-flash-3.7",
            "step-flash",
        ],
        provider: "novita",
        publisher: "StepFun",
        category: "text",
        addedDate: new Date("2026-05-29").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Novita stepfun/step-3.7-flash posted rates (2026-10-23):
            // prompt $0.20/M, completion $1.15/M, cache read $0.04/M
            promptTextTokens: perMillion(0.2),
            promptCachedTokens: perMillion(0.04),
            completionTextTokens: perMillion(1.15),
        },
        title: "Step 3.7 Flash",
        description:
            "Get quick answers to everyday questions about text and images.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        // Emits chain-of-thought (verified live); reasoning tokens are billed
        // within completion_tokens at the completionText rate.
        reasoning: true,
        contextLength: 256000,
        isSpecialized: false,
    },
    "qwen/qwen3guard-gen-8b": {
        supportedParameters: CHAT_PARAMETERS.qwenGuard,
        supportedEndpoints: [
            "/v1/chat/completions",
            "/text",
            "/text/{prompt}",
            "/v1/moderations",
        ],
        aliases: ["qwen3guard-gen-8b", "qwen-safety"],
        provider: "ovhcloud",
        publisher: "Qwen",
        category: "safety",
        addedDate: new Date("2026-02-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // OVHcloud Kepler catalog lists USD 0.12/M input, free output (2026-12-18).
            promptTextTokens: perMillion(0.12),
            completionTextTokens: perMillion(0),
        },
        title: "Qwen3Guard 8B",
        description:
            "Flags unsafe text in chat or at /v1/moderations. Nothing is blocked.",
        inputModalities: ["text"],
        outputModalities: ["text"],
        contextLength: 32768,
        // OVH's SSE returns only [DONE] for oversized input. Request JSON to
        // preserve its 400 context error, then replay successful answers as SSE.
        supportsStreaming: false,
        isSpecialized: true,
    },
    "particle-ai/particle-1": {
        supportedParameters: CHAT_PARAMETERS.openRouterParticle1,
        aliases: [],
        provider: "openrouter",
        publisher: "Particle AI",
        category: "text",
        addedDate: new Date("2026-12-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // OpenRouter's Particle AI endpoint at its posted rates
            // (2026-12-30), plus the 5.5% credit fee. The quoted rates are
            // estimates; OpenRouter's receipt settles the debit.
            promptTextTokens: perMillion(0.07) * 1.055,
            promptCachedTokens: perMillion(0.03) * 1.055,
            promptImageTokens: perMillion(0.07) * 1.055,
            completionTextTokens: perMillion(0.5) * 1.055,
        },
        billing: { resolveTotalCost: reportedTextCost(1.055) },
        title: "Particle-1",
        description:
            "Particle-1 is a token-efficient agentic coding model from Particle AI, post-trained on DeepSeek V4.1 Flash. It is suited for software engineering work such as terminal workflows, codebase changes, and data engineering tasks, and is trained to complete them with substantially fewer reasoning and tool-call tokens while keeping accuracy close to its base model.",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        tools: true,
        reasoning: true,
        contextLength: 1048576,
        isSpecialized: false,
    },
} as const satisfies Record<string, ModelDefinition>;

export const TEXT_SERVICES = mergeFallbacks(TEXT_BASE_SERVICES, TEXT_FALLBACKS);
