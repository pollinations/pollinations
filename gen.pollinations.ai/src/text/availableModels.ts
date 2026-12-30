import { resolveModelName } from "@shared/registry/registry.ts";
import { portkeyConfig } from "./configs/modelConfigs.js";
import midijourneyPrompt from "./personas/midijourney.js";
import { BASE_PROMPTS } from "./prompts/systemPrompts.js";
import { createClaudeThinkingTransform } from "./transforms/createClaudeThinkingTransform.ts";
import { createGeminiThinkingTransform } from "./transforms/createGeminiThinkingTransform.ts";
import {
    adaptGoogleSearchToolForOpenRouter,
    adaptGoogleSearchToolForVertex,
    createOpenRouterGoogleSearchTransform,
} from "./transforms/createGeminiToolsTransform.ts";
import { createMessageTransform } from "./transforms/createMessageTransform.js";
import {
    createReasoningEffortTransform,
    remapReasoningEffort,
} from "./transforms/createReasoningEffortTransform.ts";
import { createSystemPromptTransform } from "./transforms/createSystemPromptTransform.js";
import { mediaToBedrock } from "./transforms/mediaToBedrock.ts";
import { mediaToVercelFiles } from "./transforms/mediaToVercelFiles.ts";
import {
    omitParameters,
    preferTemperature,
} from "./transforms/parameterTransforms.js";
import { addDefaultTools, pipe } from "./transforms/pipe.js";
import { sanitizeToolSchemas } from "./transforms/sanitizeToolSchemas.js";
import type { TransformFn, TransformOptions } from "./types.js";

// Fireworks reasoning models: disable thinking via reasoning_effort:"none".
const fireworksThinking = createReasoningEffortTransform("toggle");
// reasoning_effort values these providers 400 on, mapped to the nearest level
// they accept (probed 2026-11-15, #19784).
const maxToXhigh = { max: "xhigh" };
const maxToHigh = { max: "high" };
const minimalToLow = { minimal: "low" };
const maxToXhighAndMinimalToLow = { ...maxToXhigh, ...minimalToLow };
const noneAndMinimalToLow = { none: "low", ...minimalToLow };
// Hy4.1 Flash has two modes: `high` and off.
// https://huggingface.co/tencent/Hy4.1-flash
const onlyHigh = {
    minimal: "none", // As on Chat; native Responses skips the transform.
    low: "high",
    medium: "high",
    xhigh: "high",
    ...maxToHigh,
};
const effortMaxToXhigh = remapReasoningEffort(maxToXhigh);
const gptOssEffort = remapReasoningEffort({
    none: "low",
    xhigh: "high",
    max: "high",
});
// Grok 4.6/4.7 reject `stop` on Azure and direct xAI (#22426).
const grok46Transform = pipe(
    remapReasoningEffort({ none: "low", max: "xhigh" }),
    omitParameters("stop"),
);
const kimiK26Effort = remapReasoningEffort({ xhigh: "max" });
const inceptionEffort = remapReasoningEffort({
    none: "instant",
    minimal: "instant",
    xhigh: "high",
    max: "high",
});
// The OpenRouter-style reasoning object, for providers that read only
// reasoning_effort.
const reasoningAsEffort: TransformFn = (messages, options) => {
    const reasoning = options.reasoning as
        | { enabled?: boolean; effort?: string }
        | undefined;
    return {
        messages,
        options: {
            ...options,
            // Turning reasoning off wins over any level sent with it.
            reasoning_effort:
                reasoning?.enabled === false
                    ? "none"
                    : (options.reasoning_effort ?? reasoning?.effort),
        },
    };
};
const inceptionReasoning = pipe(reasoningAsEffort, inceptionEffort);
// Reasoning switched on without a level means medium, as on OpenRouter.
// DeepInfra's Gemma reasons only when given an effort.
const gemmaReasoning: TransformFn = (messages, options) => {
    const reasoning = options.reasoning as
        | { enabled?: boolean; effort?: string }
        | undefined;
    return reasoningAsEffort(messages, {
        ...options,
        ...(reasoning?.enabled === true &&
            !reasoning.effort && {
                reasoning: { ...reasoning, effort: "medium" },
            }),
    });
};
// OpenRouter endpoints with mandatory reasoning answer 400 to an off request.
// Leaving it out would run their default, `max`, so reasoningEffortMap sends
// `low`. Of the reasoning object, only the caller's visibility choice is kept.
const noneToLow = { none: "low" };
const reasoningOffAsEffort: TransformFn = (messages, options) => {
    const reasoning = options.reasoning as
        | { enabled?: boolean; effort?: string; exclude?: boolean }
        | undefined;
    // Off in either field wins over a level or budget sent with it.
    if (
        options.reasoning_effort !== "none" &&
        reasoning?.enabled !== false &&
        reasoning?.effort !== "none"
    )
        return { messages, options };
    return {
        messages,
        options: {
            ...options,
            reasoning_effort: "none",
            reasoning: reasoning && { exclude: reasoning.exclude },
        },
    };
};
// Alibaba gives Qwen3.7 `low` and `medium` default thinking budgets and reserves
// them in full: a caller's token limit at or under the budget returns 400, one
// just above it cuts the answer off. So use OpenRouter's share of the limit, up
// to Alibaba's default.
const effortBudgets: Record<string, { max: number; share: number }> = {
    low: { max: 8192, share: 0.2 },
    medium: { max: 32768, share: 0.5 },
};
const alibabaQwen37Reasoning = pipe(
    reasoningAsEffort,
    fireworksThinking,
    effortMaxToXhigh,
    (messages, options) => {
        const reasoning = options.reasoning as
            | { max_tokens?: number }
            | undefined;
        const limit = options.max_tokens ?? options.max_completion_tokens;
        const effort = effortBudgets[options.reasoning_effort ?? ""];
        const budget =
            reasoning?.max_tokens ??
            (limit && effort
                ? Math.min(
                      effort.max,
                      Math.max(1, Math.floor(limit * effort.share)),
                  )
                : undefined);
        return {
            messages,
            options: { ...options, thinking_budget: budget },
        };
    },
);
// Azure DeepSeek V4 accepts only none, high and max.
const azureDeepSeekEffort = remapReasoningEffort({
    none: "none", // Preserve case-insensitive requests to disable reasoning.
    minimal: "none",
    low: "high",
    medium: "high",
    xhigh: "max",
});
// MiniMax M2: reasoning is mandatory (rejects "none"/"minimal").
const mandatoryReasoning = createReasoningEffortTransform("mandatory");
// Fireworks caches matching prefixes automatically and rejects Anthropic markers.
const stripFireworksCacheControl: TransformFn = (messages, options) => ({
    messages: messages.map((message) => {
        const { cache_control: _messageCache, ...rest } = message;
        if (!Array.isArray(rest.content)) return rest;
        return {
            ...rest,
            content: rest.content.map((part) => {
                if (!part || typeof part !== "object" || Array.isArray(part))
                    return part;
                const { cache_control: _partCache, ...cleanPart } =
                    part as Record<string, unknown>;
                return cleanPart;
            }),
        };
    }),
    options,
});
const fireworksThinkingWithoutCacheControl = pipe(
    stripFireworksCacheControl,
    fireworksThinking,
);
// Hy4.1 Flash thinks by default on Fireworks but not on DeepInfra, so both get
// `none` unless the caller turns thinking on. With thinking on, either route can
// return parallel tool calls as plain text (probed 2026-12-29).
const hy41FlashThinking = pipe(
    gemmaReasoning,
    (messages, options) => ({
        messages,
        options: {
            ...options,
            reasoning_effort:
                options.reasoning_effort ??
                (options.adaptiveThinking ? "high" : "none"),
        },
    }),
    fireworksThinkingWithoutCacheControl,
);
const mandatoryReasoningWithoutCacheControl = pipe(
    stripFireworksCacheControl,
    mandatoryReasoning,
);
// Models that 400/500 when reasoning_effort is forwarded (no reasoning mode).
const stripReasoning = createReasoningEffortTransform("strip");
// Azure Mistral rejects OpenAI's developer role; it means the same as system.
const developerToSystem: TransformFn = (messages, options) => ({
    messages: messages.map((message) =>
        message.role === "developer"
            ? { ...message, role: "system" as const }
            : message,
    ),
    options,
});
// Claude families differ: Haiku 4.5 uses manual budget thinking; Sonnet/Opus
// 4.6+ use adaptive + output_config.effort.
const claudeManualThinking = createClaudeThinkingTransform("budget");
const claudeAdaptiveThinking = createClaudeThinkingTransform("adaptive");
const claudeOpus5Thinking = createClaudeThinkingTransform("adaptive", true);
// Sonnet 4.6 on Bedrock accepts effort "max" (probed live 2026-11-24).
const claudeSonnet46BedrockThinking = createClaudeThinkingTransform(
    "adaptive",
    false,
    { max: "max" },
);

// Every GPT route rejects `stop`: Azure and OpenAI Chat answer "Unsupported
// parameter", and the Responses adapter has no equivalent. Dropping it keeps
// fallbacks between the two consistent (#22426).
const omitOpenAISampling = omitParameters(
    "temperature",
    "top_p",
    "top_k",
    "frequency_penalty",
    "presence_penalty",
    "repetition_penalty",
    "seed",
    "stop",
);
const omitClaudeSampling = omitParameters("temperature", "top_p", "top_k");

interface ModelDefinition {
    name: string;
    config: (options?: TransformOptions) => Record<string, unknown>;
    transform?: TransformFn;
    /** Effort substitutions shared by Chat and native Responses. */
    reasoningEffortMap?: Readonly<Record<string, string>>;
    /** Route Chat requests through the model's declared Responses endpoint. */
    useResponsesApi?: boolean;
    /** Route typed decisions directly through TypeSafe System One. */
    useSystemOneApi?: boolean;
    /** Search before formatting JSON on Gemini 2.5 through Vercel. */
    useVercelSearchFormatting?: boolean;
}

function usesGrokReasoning(options: TransformOptions): boolean {
    return (
        options.reasoning_effort !== undefined &&
        options.reasoning_effort !== "none"
    );
}

const grokTransform: TransformFn = (messages, options) =>
    usesGrokReasoning(options)
        ? { messages, options }
        : stripReasoning(messages, options);

// Novita reasoning controls: keep chain-of-thought out of answer content.
const separateNovitaReasoning: TransformFn = (messages, options) => {
    const { reasoning_effort, ...rest } = options;
    const { reasoning } = options;
    const control = reasoning as
        | { enabled?: boolean; effort?: string; exclude?: boolean }
        | undefined;
    const effort = control?.effort ?? reasoning_effort;
    return {
        messages,
        options: {
            ...rest,
            enable_thinking:
                control?.enabled ??
                (effort === undefined ? undefined : effort !== "none"),
            // Keep reasoning separate from answer content; the shared client
            // enforces the caller's visibility controls.
            separate_reasoning: true,
        },
    };
};

// Alibaba and DeepInfra Kimi reject (or garble) forced tool selection while
// thinking is enabled. DeepInfra DeepSeek V4 Pro ignores it.
const forcedToolWithoutReasoning: TransformFn = (messages, options) => {
    const toolChoice = options.tool_choice;
    const forcesTool =
        toolChoice === "required" ||
        (typeof toolChoice === "object" && toolChoice !== null);
    return {
        messages,
        options: forcesTool
            ? { ...options, reasoning_effort: "none" }
            : options,
    };
};

const toggleReasoningExceptForcedTools: TransformFn = async (
    messages,
    options,
) => {
    const toggled = await fireworksThinking(messages, options);
    return forcedToolWithoutReasoning(toggled.messages, toggled.options);
};

// DeepInfra leaves DeepSeek V4 Pro's reasoning off unless a level is sent; its
// other routes reason by default.
const deepinfraDeepSeekReasoning = pipe(
    reasoningAsEffort,
    (messages, options) => ({
        messages,
        options: {
            ...options,
            reasoning_effort: options.reasoning_effort ?? "high",
        },
    }),
    toggleReasoningExceptForcedTools,
);

// Perplexity's Agent API rejects penalties, and takes Sonar's search options
// on its web_search tool instead of as request fields.
const perplexityWebSearch: TransformFn = (messages, options) => {
    const {
        frequency_penalty: _frequencyPenalty,
        presence_penalty: _presencePenalty,
        web_search_options: webSearchOptions,
        search_domain_filter: searchDomainFilter,
        search_recency_filter: searchRecencyFilter,
        ...rest
    } = options;
    const filters = {
        ...(searchDomainFilter == null
            ? {}
            : { search_domain_filter: searchDomainFilter }),
        ...(searchRecencyFilter == null
            ? {}
            : { search_recency_filter: searchRecencyFilter }),
    };
    return {
        messages,
        options: {
            ...rest,
            perplexityWebSearch: {
                ...(webSearchOptions?.search_context_size
                    ? {
                          search_context_size:
                              webSearchOptions.search_context_size,
                      }
                    : {}),
                ...(Object.keys(filters).length ? { filters } : {}),
            },
        },
    };
};

// Audio models: default to a spoken+text reply and pick a wire format that
// matches transport (pcm16 for streaming, mp3 otherwise) unless the caller
// already specified one. A caller that explicitly asks for text-only
// modalities is left untouched — injecting an audio config would contradict
// the requested modalities and providers reject that combination.
const audioDefaultsTransform: TransformFn = (messages, options) => {
    const modalities = options.modalities || ["text", "audio"];
    if (!modalities.includes("audio")) return { messages, options };

    const voice = options.voice || options.audio?.voice || "alloy";
    const audioFormat = options.stream ? "pcm16" : "mp3";
    return {
        messages,
        options: {
            ...options,
            modalities,
            audio: options.audio
                ? {
                      ...options.audio,
                      format: options.audio.format || audioFormat,
                  }
                : { voice, format: audioFormat },
        },
    };
};

const models: ModelDefinition[] = [
    {
        name: "openai/gpt-5.4-nano:openai",
        config: portkeyConfig["gpt-5.4-nano-openai"],
        transform: omitOpenAISampling,
        // OpenAI Chat rejects tools with reasoning; Responses preserves both.
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.4-nano",
        config: portkeyConfig["gpt-5.4-nano"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhigh,
    },
    {
        name: "openai/gpt-5-nano",
        config: portkeyConfig["gpt-5-nano-2025-08-07"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToHigh,
    },
    {
        name: "openai/gpt-5-nano:openrouter:azure",
        config: portkeyConfig["gpt-5-nano-openrouter"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToHigh,
    },
    {
        name: "openai/gpt-4o-mini",
        config: portkeyConfig["openai/gpt-4o-mini"],
    },
    {
        name: "openai/gpt-4o-mini:openrouter:openai",
        config: portkeyConfig["gpt-4o-mini-openrouter"],
    },
    {
        name: "openai/gpt-5.3-codex",
        config: portkeyConfig["gpt-5.3-codex"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhighAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.3-codex:openai",
        config: portkeyConfig["gpt-5.3-codex-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-oss-20b",
        config: portkeyConfig["gpt-oss-20b"],
        transform: gptOssEffort,
    },
    {
        name: "openai/gpt-oss-20b:openrouter:parasail",
        config: portkeyConfig["openai/gpt-oss-20b:openrouter:parasail"],
        transform: gptOssEffort,
    },
    {
        name: "openai/gpt-5.4:aws",
        config: portkeyConfig["gpt-5.4-bedrock"],
        transform: omitOpenAISampling,
    },
    {
        name: "openai/gpt-5.4:openai",
        config: portkeyConfig["gpt-5.4-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhigh,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.4",
        config: portkeyConfig["gpt-5.4"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhigh,
    },
    {
        name: "openai/gpt-5.4-mini:openai",
        config: portkeyConfig["gpt-5.4-mini-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhigh,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.4-mini",
        config: portkeyConfig["gpt-5.4-mini"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhigh,
    },
    {
        name: "openai/gpt-5.5",
        config: portkeyConfig["gpt-5.5"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhighAndMinimalToLow,
    },
    {
        name: "openai/gpt-5.5:aws",
        config: portkeyConfig["gpt-5.5-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: maxToXhighAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-sol:aws",
        config: portkeyConfig["gpt-5.6-sol-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-sol",
        config: portkeyConfig["gpt-5.6-sol"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-terra:aws",
        config: portkeyConfig["gpt-5.6-terra-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-terra:openai",
        config: portkeyConfig["gpt-5.6-terra-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.1-terra",
        config: portkeyConfig["gpt-6.1-terra"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.1-terra:aws",
        config: portkeyConfig["gpt-6.1-terra-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.1-terra:openai",
        config: portkeyConfig["gpt-6.1-terra-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-terra",
        config: portkeyConfig["gpt-5.6-terra"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-luna:aws",
        config: portkeyConfig["gpt-5.6-luna-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-luna:openai",
        config: portkeyConfig["gpt-5.6-luna-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-5.6-luna",
        config: portkeyConfig["gpt-5.6-luna"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-astra:aws",
        config: portkeyConfig["gpt-6-astra-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-astra:openai",
        config: portkeyConfig["gpt-6-astra-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-astra",
        config: portkeyConfig["gpt-6-astra"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-sol",
        config: portkeyConfig["gpt-6-sol"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-sol:aws",
        config: portkeyConfig["gpt-6-sol-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-sol:openai",
        config: portkeyConfig["gpt-6-sol-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.1-sol",
        config: portkeyConfig["gpt-6.1-sol"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.1-sol:aws",
        config: portkeyConfig["gpt-6.1-sol-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.1-sol:openai",
        config: portkeyConfig["gpt-6.1-sol-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.2-astra",
        config: portkeyConfig["gpt-6.2-astra"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.2-astra:aws",
        config: portkeyConfig["gpt-6.2-astra-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.3-astra",
        config: portkeyConfig["gpt-6.3-astra"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.3-astra:aws",
        config: portkeyConfig["gpt-6.3-astra-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.2-astra:openai",
        config: portkeyConfig["gpt-6.2-astra-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.2-sol",
        config: portkeyConfig["gpt-6.2-sol"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.2-sol:aws",
        config: portkeyConfig["gpt-6.2-sol-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6.2-sol:openai",
        config: portkeyConfig["gpt-6.2-sol-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: noneAndMinimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-luna",
        config: portkeyConfig["gpt-6-luna"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-luna:aws",
        config: portkeyConfig["gpt-6-luna-bedrock"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "openai/gpt-6-luna:openai",
        config: portkeyConfig["gpt-6-luna-openai"],
        transform: omitOpenAISampling,
        reasoningEffortMap: minimalToLow,
        useResponsesApi: true,
    },
    {
        name: "inception/mercury-2",
        config: portkeyConfig["inception/mercury-2"],
        transform: pipe(omitParameters("stop"), inceptionReasoning),
    },
    {
        name: "inception/mercury-3",
        config: portkeyConfig["inception/mercury-3"],
        transform: inceptionReasoning,
    },
    {
        name: "cohere/command-a-plus",
        config: portkeyConfig["cohere/command-a-plus"],
    },
    {
        name: "qwen/qwen3-coder-30b-a3b-instruct",
        config: portkeyConfig["qwen-coder-openrouter"],
        transform: pipe(stripReasoning, omitParameters("stop")),
    },
    {
        name: "qwen/qwen3-coder-30b-a3b-instruct:aws",
        config: portkeyConfig["qwen-coder-bedrock"],
        // No default coding prompt: it makes Bedrock narrate before a tool
        // call, leaking raw <function=...> text. Qwen3-Coder has no reasoning
        // mode, and Bedrock rejects stop with a ValidationException.
        transform: pipe(stripReasoning, omitParameters("stop")),
    },
    {
        name: "qwen/qwen3-coder-next",
        config: portkeyConfig["qwen/qwen3-coder-next"],
        transform: createSystemPromptTransform(BASE_PROMPTS.coding),
    },
    {
        name: "qwen/qwen3.7-plus",
        config: portkeyConfig["qwen3.7-plus-alibaba"],
        transform: alibabaQwen37Reasoning,
    },
    {
        name: "qwen/qwen3.7-plus:openrouter:alibaba",
        config: portkeyConfig["qwen/qwen3.7-plus"],
        transform: createReasoningEffortTransform("toggle"),
    },
    {
        name: "qwen/qwen3.7-max",
        config: portkeyConfig["qwen/qwen3.7-max"],
    },
    {
        name: "qwen/qwen3.8-2.4t-a95b",
        config: portkeyConfig["qwen/qwen3.8-2.4t-a95b"],
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "qwen/qwen3.8-27b",
        config: portkeyConfig["qwen/qwen3.8-27b"],
        transform: createReasoningEffortTransform("toggle"),
    },
    {
        name: "qwen/qwen4-35b-a3b",
        config: portkeyConfig["qwen4-35b-a3b-alibaba"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen4-35b-a3b:vercel",
        config: portkeyConfig["qwen4-35b-a3b-vercel"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen4-max",
        config: portkeyConfig["qwen4-max-fireworks"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen4-max:alibaba",
        config: portkeyConfig["qwen4-max-alibaba"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen4-max:vercel",
        config: portkeyConfig["qwen4-max-vercel"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen3.8-max",
        config: portkeyConfig["qwen3.8-max-alibaba"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen3.8-max:openrouter:alibaba",
        config: portkeyConfig["qwen/qwen3.8-max"],
    },
    {
        name: "qwen/qwen3.8-max-0902",
        config: portkeyConfig["qwen3.8-max-0902"],
        transform: forcedToolWithoutReasoning,
    },
    {
        name: "qwen/qwen3.7-flash",
        config: portkeyConfig["qwen3.7-flash-alibaba"],
        transform: alibabaQwen37Reasoning,
    },
    {
        name: "qwen/qwen3.7-flash:openrouter:alibaba",
        config: portkeyConfig["qwen/qwen3.7-flash"],
        transform: createReasoningEffortTransform("toggle"),
    },
    {
        name: "qwen/qwen3.8-flash",
        config: portkeyConfig["qwen3.8-flash-alibaba"],
        transform: toggleReasoningExceptForcedTools,
    },
    {
        name: "qwen/qwen3.8-flash:openrouter:alibaba",
        config: portkeyConfig["qwen/qwen3.8-flash"],
        transform: toggleReasoningExceptForcedTools,
    },
    {
        name: "qwen/qwen3-vl-30b-a3b-instruct",
        config: portkeyConfig["qwen/qwen3-vl-30b-a3b-instruct"],
        // Vision model, no reasoning mode.
        transform: stripReasoning,
    },
    {
        name: "qwen/qwen3-vl-30b-a3b-instruct:openrouter:deepinfra",
        config: portkeyConfig["qwen3-vl-30b-openrouter"],
        transform: stripReasoning,
    },
    {
        name: "stepfun/step-3.7-flash",
        config: portkeyConfig["stepfun/step-3.7-flash"],
        transform: mandatoryReasoning,
    },
    {
        name: "stepfun/step-3.7-flash:vercel",
        config: portkeyConfig["stepfun/step-3.7-flash:vercel"],
        transform: mandatoryReasoning,
    },
    {
        name: "stepfun/step-5",
        config: portkeyConfig["stepfun/step-5"],
        transform: mandatoryReasoning,
    },
    {
        name: "stepfun/step-5:openrouter",
        config: portkeyConfig["stepfun/step-5:openrouter"],
        transform: mandatoryReasoning,
    },
    {
        name: "mistralai/mistral-small-3.2",
        config: portkeyConfig["mistral-small-2503"],
        // Mistral rejects reasoning_effort with 400; strip it.
        transform: stripReasoning,
    },
    {
        name: "mistralai/mistral-small-3.2:deepinfra",
        config: portkeyConfig["mistral-small-3.2-deepinfra"],
        transform: stripReasoning,
    },
    {
        name: "mistralai/mistral-small-4",
        config: portkeyConfig["mistral-small-2603"],
    },
    {
        name: "mistralai/mistral-small-4:openrouter",
        config: portkeyConfig["mistral-small-2603-openrouter"],
    },
    {
        name: "mistralai/mistral-5-flash",
        config: portkeyConfig["mistralai/mistral-5-flash"],
    },
    {
        name: "mistralai/mistral-5-nano",
        config: portkeyConfig["mistralai/mistral-5-nano"],
    },
    {
        name: "particle-ai/particle-1",
        config: portkeyConfig["particle-ai/particle-1"],
    },
    {
        name: "deepseek/deepseek-v4.1-flash-1017",
        config: portkeyConfig["DeepSeek-V4.1-Flash-1017"],
        transform: azureDeepSeekEffort,
    },
    {
        name: "deepseek/deepseek-v4.1-flash-1017:fireworks",
        config: portkeyConfig[
            "accounts/fireworks/models/deepseek-v4p1-flash-1017"
        ],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "deepseek/deepseek-v4.1-flash-1214",
        config: portkeyConfig[
            "accounts/fireworks/models/deepseek-v4p1-flash-1214"
        ],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "deepseek/deepseek-v4.1-flash-1214:openrouter",
        config: portkeyConfig["deepseek/deepseek-v4.1-flash-1214:openrouter"],
        transform: fireworksThinking,
    },
    {
        name: "deepseek/deepseek-v4-flash-vision-exp",
        config: portkeyConfig["deepseek-ai/DeepSeek-V4-Flash-Vision-Exp"],
        transform: fireworksThinking,
    },
    {
        name: "google/gemma-4-26b-a4b-it",
        config: portkeyConfig["google/gemma-4-26b-a4b-it"],
    },
    {
        name: "google/gemma-4-26b-a4b-it:deepinfra",
        config: portkeyConfig["google/gemma-4-26B-A4B-it"],
    },
    {
        name: "google/gemma-4-31b-it",
        config: portkeyConfig["google/gemma-4-31B-it-turbo"],
        transform: gemmaReasoning,
    },
    {
        name: "google/gemma-4-31b-it:openrouter:primeintellect-fp8",
        config: portkeyConfig["google/gemma-4-31b-it"],
    },
    {
        name: "deepseek/deepseek-v4-pro",
        config: portkeyConfig["deepseek-ai/DeepSeek-V4-Pro-0813"],
        transform: deepinfraDeepSeekReasoning,
    },
    {
        name: "deepseek/deepseek-v4-pro:vercel:alibaba",
        config: portkeyConfig["deepseek/deepseek-v4-pro:vercel:alibaba"],
        transform: pipe(reasoningAsEffort, fireworksThinking),
    },
    {
        name: "x-ai/grok-4.20",
        config: (options = {}) =>
            (usesGrokReasoning(options)
                ? portkeyConfig["grok-4-20-reasoning"]
                : portkeyConfig["grok-4-20-non-reasoning"])(),
        transform: pipe(effortMaxToXhigh, grokTransform),
    },
    {
        name: "x-ai/grok-4.20:openrouter:xai-zdr",
        config: portkeyConfig["grok-openrouter-xai-zdr"],
        transform: grokTransform,
    },
    {
        name: "x-ai/grok-4.3",
        config: portkeyConfig["grok-4.3"],
        transform: effortMaxToXhigh,
    },
    {
        name: "x-ai/grok-4.3:openrouter:xai-zdr",
        config: portkeyConfig["grok-large-openrouter-xai-zdr"],
    },
    {
        name: "x-ai/grok-4.6",
        config: portkeyConfig["grok-4.6"],
        transform: grok46Transform,
    },
    {
        name: "x-ai/grok-4.7",
        config: portkeyConfig["grok-4.7"],
        transform: grok46Transform,
    },
    {
        name: "x-ai/grok-4.7:azure:datazone",
        config: portkeyConfig["grok-4.7-datazone"],
        transform: grok46Transform,
    },
    {
        name: "x-ai/grok-4.7:xai",
        config: portkeyConfig["grok-4.7-xai"],
        transform: grok46Transform,
    },
    {
        name: "x-ai/grok-4.6:aws",
        config: portkeyConfig["grok-4.6-bedrock"],
    },
    {
        name: "openai/gpt-audio-mini",
        config: portkeyConfig["gpt-audio-mini-2025-12-15"],
        // Audio models don't support reasoning_effort; Azure rejects `stop` (#23146).
        transform: pipe(
            audioDefaultsTransform,
            stripReasoning,
            omitParameters("stop"),
        ),
    },
    {
        name: "openai/gpt-audio-1.5",
        config: portkeyConfig["gpt-audio-1.5"],
        transform: pipe(
            audioDefaultsTransform,
            stripReasoning,
            omitParameters("stop"),
        ),
    },
    {
        name: "openai/gpt-audio-mini:openai",
        config: portkeyConfig["gpt-audio-mini-openai"],
        transform: pipe(audioDefaultsTransform, stripReasoning),
    },
    {
        name: "openai/gpt-audio-1.5:openai",
        config: portkeyConfig["gpt-audio-1.5-openai"],
        transform: pipe(audioDefaultsTransform, stripReasoning),
    },
    {
        name: "anthropic/claude-haiku-4.5",
        config: portkeyConfig["anthropic/claude-haiku-4.5"],
        transform: pipe(claudeManualThinking, preferTemperature),
    },
    {
        name: "anthropic/claude-haiku-4.5:aws",
        config: portkeyConfig["anthropic/claude-haiku-4.5:aws"],
        transform: pipe(claudeManualThinking, preferTemperature),
    },
    {
        name: "anthropic/claude-haiku-5.5",
        config: portkeyConfig["anthropic/claude-haiku-5.5"],
        // Sampling parameters are rejected on this model.
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-haiku-5.5:aws",
        config: portkeyConfig["anthropic/claude-haiku-5.5:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-sonnet-4.6",
        config: portkeyConfig["claude-sonnet-4-6"],
        transform: pipe(claudeAdaptiveThinking, preferTemperature),
    },
    {
        name: "anthropic/claude-sonnet-4.6:aws",
        config: portkeyConfig["anthropic/claude-sonnet-4.6:aws"],
        transform: pipe(claudeSonnet46BedrockThinking, preferTemperature),
    },
    {
        name: "anthropic/claude-sonnet-5",
        config: portkeyConfig["claude-sonnet-5"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-sonnet-5:aws",
        config: portkeyConfig["anthropic/claude-sonnet-5:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-fable-5.2",
        config: portkeyConfig["anthropic/claude-fable-5.2"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-fable-5.2:aws",
        config: portkeyConfig["anthropic/claude-fable-5.2:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-sonnet-5.5",
        config: portkeyConfig["anthropic/claude-sonnet-5.5"],
        // Reasoning is mandatory on this route and sampling params are rejected.
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-sonnet-5.5:aws",
        config: portkeyConfig["anthropic/claude-sonnet-5.5:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-sonnet-5.6",
        config: portkeyConfig["anthropic/claude-sonnet-5.6"],
        // Reasoning is mandatory on this route and sampling params are rejected.
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-sonnet-5.6:aws",
        config: portkeyConfig["anthropic/claude-sonnet-5.6:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-4.6",
        config: portkeyConfig["anthropic/claude-opus-4.6"],
        transform: pipe(claudeAdaptiveThinking, preferTemperature),
    },
    {
        name: "anthropic/claude-opus-4.6:aws",
        config: portkeyConfig["anthropic/claude-opus-4.6:aws"],
        transform: pipe(claudeAdaptiveThinking, preferTemperature),
    },
    {
        name: "anthropic/claude-opus-4.7",
        config: portkeyConfig["anthropic/claude-opus-4.7"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-4.7:aws",
        config: portkeyConfig["anthropic/claude-opus-4.7:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5",
        config: portkeyConfig["claude-opus-5"],
        transform: pipe(claudeOpus5Thinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5:aws",
        config: portkeyConfig["anthropic/claude-opus-5:aws"],
        transform: pipe(claudeOpus5Thinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5.5",
        config: portkeyConfig["anthropic/claude-opus-5.5"],
        // Adaptive thinking is always enabled for this model.
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5.5:aws",
        config: portkeyConfig["anthropic/claude-opus-5.5:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5.6",
        config: portkeyConfig["anthropic/claude-opus-5.6"],
        // Adaptive thinking is always enabled for this model.
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5.6:aws",
        config: portkeyConfig["anthropic/claude-opus-5.6:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5.5:fast",
        config: portkeyConfig["claude-opus-5.5-fast-vercel"],
        transform: pipe(mandatoryReasoning, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-opus-5.5:fast:openrouter:anthropic-fast",
        config: portkeyConfig["claude-opus-5.5-fast-openrouter-anthropic-fast"],
        transform: pipe(mandatoryReasoning, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-fable-5",
        config: portkeyConfig["claude-fable-5"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-fable-5:openrouter:vertex-global",
        config: portkeyConfig["claude-fable-5-openrouter-vertex"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-fable-5.1",
        config: portkeyConfig["anthropic/claude-fable-5.1"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "anthropic/claude-fable-5.1:aws",
        config: portkeyConfig["anthropic/claude-fable-5.1:aws"],
        transform: pipe(claudeAdaptiveThinking, omitClaudeSampling),
    },
    {
        name: "google/gemini-3-flash-preview",
        config: portkeyConfig["google/gemini-3-flash-preview"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            createGeminiThinkingTransform("v3-flash"),
        ),
    },
    {
        name: "google/gemini-3-flash-preview:openrouter:vertex-global",
        config: portkeyConfig["gemini-3-flash-openrouter-vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-flash"),
        ),
    },
    {
        name: "google/gemini-3.7-flash",
        config: portkeyConfig["google/gemini-3.7-flash"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            // Gemini 3.7 requires reasoning; map `none` to its lowest level.
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-3.7-flash:openrouter:vertex-global",
        config: portkeyConfig["gemini-openrouter-vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-3.8-flash",
        config: portkeyConfig["google/gemini-3.8-flash"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            // Gemini 3.8 requires reasoning; map `none` to its lowest level.
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-3.8-flash:openrouter:vertex-global",
        config: portkeyConfig["gemini-3.8-openrouter-vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-carbon",
        config: portkeyConfig["google/gemini-4-carbon"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            // Gemini 4 Carbon requires reasoning; map `none` to its lowest level.
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-carbon:openrouter:ai-studio",
        config: portkeyConfig["google/gemini-4-carbon:openrouter:ai-studio"],
        transform: pipe(
            sanitizeToolSchemas,
            createOpenRouterGoogleSearchTransform("exa"),
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-hydrogen",
        config: portkeyConfig["google/gemini-4-hydrogen"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-hydrogen:openrouter:vertex-global",
        config: portkeyConfig[
            "google/gemini-4-hydrogen:openrouter:vertex-global"
        ],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-helium",
        config: portkeyConfig["google/gemini-helium"],
        transform: pipe(
            sanitizeToolSchemas,
            mediaToVercelFiles,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-helium:google",
        config: portkeyConfig["google/gemini-helium:google"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-helium:openrouter:vertex-global",
        config: portkeyConfig["google/gemini-helium:openrouter:vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            createOpenRouterGoogleSearchTransform("exa"),
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-neon",
        config: portkeyConfig["google/gemini-4-neon"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-neon:openrouter:vertex-global",
        config: portkeyConfig["google/gemini-4-neon:openrouter:vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-argon",
        config: portkeyConfig["google/gemini-4-argon"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            // Gemini 4 Argon requires reasoning; map `none` to its lowest level.
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-4-argon:openrouter:ai-studio",
        config: portkeyConfig["gemini-4-argon-openrouter-ai-studio"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-2.5-flash-lite:search:vercel",
        useVercelSearchFormatting: true,
        config: portkeyConfig["google/gemini-2.5-flash-lite:search:vercel"],
        transform: pipe(
            sanitizeToolSchemas,
            mediaToVercelFiles,
            addDefaultTools([
                {
                    type: "vercel:exa_search",
                    config: { type: "instant", num_results: 5 },
                },
            ]),
            (messages, options) => ({
                messages,
                options: {
                    ...options,
                    tool_choice: options.tools?.length
                        ? (options.tool_choice ?? "required")
                        : options.tool_choice,
                },
            }),
            createGeminiThinkingTransform("v2.5", "gateway"),
        ),
    },
    {
        name: "google/gemini-3.5-flash-lite",
        config: portkeyConfig["google/gemini-3.5-flash-lite"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            createGeminiThinkingTransform("v3-flash"),
        ),
    },
    {
        name: "google/gemini-3.5-flash-lite:openrouter:vertex-global",
        config: portkeyConfig["gemini-flash-lite-3.5-openrouter-vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-flash"),
        ),
    },
    {
        name: "google/gemini-2.5-flash-lite",
        config: portkeyConfig["google/gemini-2.5-flash-lite"],
        transform: pipe(
            sanitizeToolSchemas,
            mediaToVercelFiles,
            createGeminiThinkingTransform("v2.5", "gateway"),
        ),
    },
    {
        name: "google/gemini-2.5-flash-lite:openrouter:ai-studio",
        config: portkeyConfig["gemini-fast-openrouter-ai-studio"],
        transform: pipe(
            sanitizeToolSchemas,
            createGeminiThinkingTransform("v2.5", "gateway"),
        ),
    },
    {
        name: "google/gemini-2.5-flash-lite:search",
        config: portkeyConfig["google/gemini-2.5-flash-lite:search"],
        transform: pipe(
            sanitizeToolSchemas,
            (messages, options) => ({
                messages,
                options: {
                    ...options,
                    plugins:
                        options.tools?.length === 0 ||
                        options.tool_choice === "none"
                            ? []
                            : [{ id: "web", engine: "exa", max_results: 5 }],
                },
            }),
            createGeminiThinkingTransform("v2.5", "gateway"),
        ),
    },
    {
        name: "respan/span-01-lite",
        config: portkeyConfig["span-01-lite"],
        useSystemOneApi: true,
    },
    {
        name: "typesafe/jev-1.14",
        config: portkeyConfig["jev-1.14"],
        useSystemOneApi: true,
    },
    {
        name: "typesafe/jev-1.14:openrouter:typesafe",
        config: portkeyConfig["typesafe/jev-1.14:openrouter:typesafe"],
        useSystemOneApi: true,
    },
    {
        name: "typesafe/jev-1.16",
        config: portkeyConfig["jev-1.16"],
        useSystemOneApi: true,
    },
    {
        name: "typesafe/jev-1.16:openrouter:typesafe",
        config: portkeyConfig["typesafe/jev-1.16:openrouter:typesafe"],
        useSystemOneApi: true,
    },
    {
        name: "baseten/bison-1",
        config: portkeyConfig["baseten/bison-1"],
        useSystemOneApi: true,
    },
    {
        name: "baseten/bison-1:openrouter:baseten",
        config: portkeyConfig["baseten/bison-1:openrouter:baseten"],
        useSystemOneApi: true,
    },
    {
        name: "baseten/groundhog-1",
        config: portkeyConfig["baseten/groundhog-1"],
        useSystemOneApi: true,
    },
    {
        name: "baseten/groundhog-1:openrouter:baseten",
        config: portkeyConfig["baseten/groundhog-1:openrouter:baseten"],
        useSystemOneApi: true,
    },
    {
        name: "jaredpalmer/kev-4b",
        config: portkeyConfig["kev-4b"],
        useSystemOneApi: true,
    },
    {
        name: "perplexity/pplx-decider-v1.3",
        config: portkeyConfig["pplx-decider-v1.3"],
        useSystemOneApi: true,
    },
    {
        name: "perplexity/pplx-decider-v1.3:perplexity",
        config: portkeyConfig["perplexity/pplx-decider-v1.3:perplexity"],
        useSystemOneApi: true,
    },
    {
        name: "cloudflare/clef-2",
        config: portkeyConfig["cloudflare/clef-2"],
        useSystemOneApi: true,
    },
    {
        name: "nace-ai/drex-max-v2",
        config: portkeyConfig["nace-ai/drex-max-v2"],
        useSystemOneApi: true,
    },
    {
        name: "nace-ai/drex-max-v2:openrouter:deepinfra",
        config: portkeyConfig["nace-ai/drex-max-v2:openrouter:deepinfra"],
        useSystemOneApi: true,
    },
    {
        name: "liquid/d1.3-ultra",
        config: portkeyConfig["liquid/d1.3-ultra"],
        useSystemOneApi: true,
    },
    {
        name: "liquid/d1.3-ultra:openrouter",
        config: portkeyConfig["liquid/d1.3-ultra:openrouter"],
        useSystemOneApi: true,
    },
    {
        name: "liquid/d1.2",
        config: portkeyConfig["liquid/d1.2"],
        useSystemOneApi: true,
    },
    {
        name: "liquid/d1.2:openrouter",
        config: portkeyConfig["liquid/d1.2:openrouter"],
        useSystemOneApi: true,
    },
    {
        name: "inferenceport-ai/ipai-3-flash",
        config: portkeyConfig["inferenceport-ai/ipai-3-flash"],
    },
    {
        name: "inferenceport-ai/ipai-3-pro",
        config: portkeyConfig["inferenceport-ai/ipai-3-pro"],
    },
    {
        name: "inferenceport-ai/ipai-3-max",
        config: portkeyConfig["inferenceport-ai/ipai-3-max"],
    },
    {
        name: "inferenceport-ai/ipai-3-ultra",
        config: portkeyConfig["inferenceport-ai/ipai-3-ultra"],
    },
    {
        name: "inferenceport-ai/lightning-text-v2.1",
        config: portkeyConfig["inferenceport-lightning-text-v2.1"],
    },
    {
        name: "inferenceport-ai/lightning-text-v2",
        config: portkeyConfig["inferenceport-lightning-text-v2"],
    },
    {
        name: "openai/gpt-6-luna-decisions",
        config: portkeyConfig["gpt-6-luna-decisions"],
        useSystemOneApi: true,
    },
    {
        name: "openai/gpt-6-luna-decisions:openai",
        config: portkeyConfig["openai/gpt-6-luna-decisions:openai"],
        useSystemOneApi: true,
    },
    {
        name: "openai/gpt-6-luna-decisions:openrouter",
        config: portkeyConfig["openai/gpt-6-luna-decisions:openrouter"],
        useSystemOneApi: true,
    },
    {
        name: "microsoft/microsoft-decision-1.1",
        config: portkeyConfig["microsoft-decision-1.1-azure"],
        useSystemOneApi: true,
    },
    {
        name: "microsoft/microsoft-decision-1.1:vercel",
        config: portkeyConfig["microsoft/microsoft-decision-1.1:vercel"],
        useSystemOneApi: true,
    },
    {
        name: "microsoft/microsoft-decision-1.1:openrouter",
        config: portkeyConfig["microsoft/microsoft-decision-1.1:openrouter"],
        useSystemOneApi: true,
    },
    {
        name: "heygen/heygen-decision-1",
        config: portkeyConfig["heygen/heygen-decision-1"],
        useSystemOneApi: true,
    },
    {
        name: "microsoft/microsoft-decision-1",
        config: portkeyConfig["microsoft-decision-1-azure"],
        useSystemOneApi: true,
    },
    {
        name: "microsoft/microsoft-decision-1:vercel",
        config: portkeyConfig["microsoft/microsoft-decision-1:vercel"],
        useSystemOneApi: true,
    },
    {
        name: "microsoft/microsoft-decision-1:openrouter",
        config: portkeyConfig["microsoft/microsoft-decision-1:openrouter"],
        useSystemOneApi: true,
    },
    {
        name: "google/gemini-decision-1",
        config: portkeyConfig["google/gemini-decision-1"],
        useSystemOneApi: true,
    },
    {
        name: "google/gemini-decision-1:openrouter:ai-studio",
        config: portkeyConfig["google/gemini-decision-1:openrouter:ai-studio"],
        useSystemOneApi: true,
    },
    {
        name: "google/gemini-decision-2",
        config: portkeyConfig["google/gemini-decision-2"],
        useSystemOneApi: true,
    },
    {
        name: "google/gemini-decision-2:openrouter:vertex-global",
        config: portkeyConfig[
            "google/gemini-decision-2:openrouter:vertex-global"
        ],
        useSystemOneApi: true,
    },
    {
        name: "pollinations/midijourney",
        config: portkeyConfig["gpt-5.4-mini-chat"],
        transform: pipe(
            createMessageTransform(midijourneyPrompt),
            omitOpenAISampling,
        ),
        reasoningEffortMap: maxToXhigh,
    },
    {
        name: "pollinations/midijourney-large",
        config: portkeyConfig["gpt-5.5-chat"],
        transform: pipe(
            createMessageTransform(midijourneyPrompt),
            omitOpenAISampling,
        ),
        reasoningEffortMap: maxToXhighAndMinimalToLow,
    },
    {
        name: "perplexity/sonar:vercel",
        config: portkeyConfig["perplexity/sonar:vercel"],
        transform: pipe(perplexityWebSearch, omitParameters("stop")),
        useResponsesApi: true,
    },
    {
        name: "perplexity/sonar",
        config: portkeyConfig["perplexity/sonar"],
        // The stateless Responses adapter rejects `stop` (#22426).
        transform: pipe(perplexityWebSearch, omitParameters("stop")),
        useResponsesApi: true,
    },
    {
        name: "moonshotai/kimi-k2.6",
        config: portkeyConfig["Kimi-K2.6"],
        transform: pipe(fireworksThinking, kimiK26Effort),
    },
    {
        name: "moonshotai/kimi-k2.6:deepinfra",
        config: portkeyConfig["moonshotai/Kimi-K2.6"],
        transform: toggleReasoningExceptForcedTools,
    },
    {
        name: "moonshotai/kimi-k2.7-code",
        config: portkeyConfig["kimi-code-openrouter-moonshot"],
        transform: mandatoryReasoning,
    },
    {
        name: "moonshotai/kimi-k2.7-code:openrouter:coreweave-int4",
        config: portkeyConfig["kimi-code-openrouter-coreweave"],
        transform: mandatoryReasoning,
    },
    {
        name: "moonshotai/kimi-k3",
        config: portkeyConfig["moonshotai/kimi-k3"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "moonshotai/kimi-k3:azure:fireworks",
        config: portkeyConfig["moonshotai/kimi-k3:azure:fireworks"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "moonshotai/kimi-k3.1-pro-highspeed",
        config: portkeyConfig["moonshotai/kimi-k3.1-pro-highspeed"],
        transform: pipe(reasoningAsEffort, fireworksThinking),
    },
    {
        name: "moonshotai/kimi-k3.1-pro-highspeed:vercel",
        config: portkeyConfig["moonshotai/kimi-k3.1-pro-highspeed:vercel"],
    },
    {
        name: "subquadratic/subq-savant-1.4",
        config: portkeyConfig["subquadratic/subq-savant-1.4"],
        transform: mandatoryReasoning,
    },
    {
        name: "amazon/ergo-1.0",
        config: portkeyConfig["ergo-1.0-bedrock"],
        transform: mandatoryReasoning,
    },
    {
        name: "amazon/ergo-1.0:vercel",
        config: portkeyConfig["amazon/ergo-1.0:vercel"],
        transform: mandatoryReasoning,
    },
    {
        name: "minimax/minimax-m4",
        config: portkeyConfig["minimax/minimax-m4"],
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "minimax/minimax-m4:vercel",
        config: portkeyConfig["minimax/minimax-m4:vercel"],
        transform: mandatoryReasoning,
    },
    {
        name: "minimax/minimax-m4:openrouter",
        config: portkeyConfig["minimax/minimax-m4:openrouter"],
        transform: mandatoryReasoning,
    },
    {
        name: "reflection/beam-1.0",
        config: portkeyConfig["reflection/beam-1.0"],
    },
    {
        name: "reflection/beam-1.0:openrouter",
        config: portkeyConfig["reflection/beam-1.0:openrouter"],
        transform: reasoningOffAsEffort,
        reasoningEffortMap: noneToLow,
    },
    {
        name: "tencent/hy4.1-flash",
        config: portkeyConfig["accounts/fireworks/models/hy4p1-flash"],
        transform: hy41FlashThinking,
        reasoningEffortMap: onlyHigh,
    },
    {
        name: "tencent/hy4.1-flash:deepinfra",
        config: portkeyConfig["tencent/Hy4.1-flash"],
        transform: hy41FlashThinking,
        reasoningEffortMap: onlyHigh,
    },
    {
        name: "tencent/hy4-flash",
        config: portkeyConfig["accounts/fireworks/models/hy4-flash"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "tencent/hy4-flash:deepinfra",
        config: portkeyConfig["tencent/Hy4-flash"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "tencent/hy4",
        config: portkeyConfig["tencent/hy4"],
    },
    {
        name: "tencent/hy4:deepinfra",
        config: portkeyConfig["tencent/Hy4"],
    },
    {
        name: "upstage/solar-mini-4-5",
        config: portkeyConfig["upstage/solar-mini-4-5"],
    },
    {
        name: "thinkingmachines/inkling-2-mini",
        config: portkeyConfig["thinkingmachines/inkling-2-mini"],
    },
    {
        name: "thinkingmachines/inkling-2-small",
        config: portkeyConfig["thinkingmachines/inkling-2-small"],
    },
    {
        name: "thinkingmachines/inkling-small",
        config: portkeyConfig["thinkingmachines/inkling-small"],
        transform: mediaToVercelFiles,
    },
    {
        name: "nvidia/nemotron-3-ultra",
        config: portkeyConfig["azure/Nemotron-3-Ultra"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3-ultra:fireworks",
        config: portkeyConfig["nvidia/nemotron-3-ultra:fireworks"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3-ultra:deepinfra",
        config: portkeyConfig["nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3.5-lightning",
        config: portkeyConfig["azure/Nemotron-3.5-Lightning"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3.5-lightning:classic",
        config: portkeyConfig["nvidia/nemotron-3.5-lightning:classic"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3.5-lightning:fireworks",
        config: portkeyConfig["nvidia/nemotron-3.5-lightning:fireworks"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3.5-lightning:deepinfra",
        config: portkeyConfig["nvidia/NVIDIA-Nemotron-3.5-Lightning"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "nvidia/nemotron-3.5-super-vl",
        config: portkeyConfig["nvidia/NVIDIA-Nemotron-3.5-Super-VL"],
        transform: fireworksThinking,
    },
    {
        name: "nvidia/nemotron-3.5-super-vl:openrouter:together",
        config: portkeyConfig["nemotron-3.5-super-vl-openrouter-together"],
        transform: fireworksThinking,
    },
    {
        name: "xiaomi/mimo-v2.6-flash",
        config: portkeyConfig["xiaomi/mimo-v2.6-flash"],
        transform: separateNovitaReasoning,
    },
    {
        name: "xiaomi/mimo-v2.6-flash:deepinfra",
        config: portkeyConfig["xiaomi/mimo-v2.6-flash:deepinfra"],
    },
    {
        name: "xiaomi/mimo-v2.6-pro",
        config: portkeyConfig["xiaomi/mimo-v2.6-pro"],
        transform: separateNovitaReasoning,
    },
    {
        name: "xiaomi/mimo-v2.6-pro:deepinfra",
        config: portkeyConfig["xiaomi/mimo-v2.6-pro:deepinfra"],
    },
    {
        name: "google/gemini-3.1-pro-preview",
        config: portkeyConfig["google/gemini-3.1-pro-preview"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForVertex,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "google/gemini-3.1-pro-preview:openrouter:vertex-global",
        config: portkeyConfig["gemini-large-openrouter-vertex-global"],
        transform: pipe(
            sanitizeToolSchemas,
            adaptGoogleSearchToolForOpenRouter,
            createGeminiThinkingTransform("v3-pro"),
        ),
    },
    {
        name: "amazon/nova-micro-v1",
        config: portkeyConfig["nova-micro"],
        // AWS Nova Micro doesn't support reasoning_effort.
        transform: stripReasoning,
    },
    {
        name: "amazon/nova-2-lite-v1",
        config: portkeyConfig["nova-2-lite"],
        transform: mediaToBedrock,
    },
    {
        name: "z-ai/glm-5.2",
        config: portkeyConfig["zai-org/GLM-5.2"],
        transform: fireworksThinking,
    },
    {
        name: "z-ai/glm-5.2:openrouter:z-ai-fp8",
        config: portkeyConfig["glm-5.2-openrouter-zai"],
        transform: fireworksThinking,
    },
    {
        name: "z-ai/glm-5.4",
        config: portkeyConfig["z-ai/glm-5.4"],
    },
    {
        name: "z-ai/glm-5.4:openrouter:primeintellect",
        config: portkeyConfig["z-ai/glm-5.4:openrouter:primeintellect"],
        transform: reasoningOffAsEffort,
        reasoningEffortMap: noneToLow,
    },
    {
        name: "z-ai/glm-5.3",
        config: portkeyConfig["z-ai/glm-5.3"],
        // Reasoning is mandatory; off requests keep the upstream default.
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "z-ai/glm-5.3:azure:fireworks",
        config: portkeyConfig["z-ai/glm-5.3:azure:fireworks"],
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "z-ai/glm-5.3-flash",
        config: portkeyConfig["z-ai/glm-5.3-flash"],
        // Reasoning is mandatory; off requests keep the upstream default.
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "z-ai/glm-5.3-flash:azure:fireworks",
        config: portkeyConfig["z-ai/glm-5.3-flash:azure:fireworks"],
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "z-ai/glm-5.3-flashx",
        config: portkeyConfig["z-ai/glm-5.3-flashx"],
        // OpenRouter answers 400 to off requests, so both routes keep the
        // upstream default and a retry behaves the same.
        transform: mandatoryReasoning,
    },
    {
        name: "z-ai/glm-5.3-flashx:openrouter:z-ai-fp8",
        config: portkeyConfig["z-ai/glm-5.3-flashx:openrouter:z-ai-fp8"],
        transform: mandatoryReasoning,
    },
    {
        name: "minimax/minimax-m2.7",
        config: portkeyConfig["minimax/minimax-m2.7"],
        // Reasoning mandatory: rejects "none"/"minimal", accepts low/medium/high.
        transform: mandatoryReasoning,
    },
    {
        name: "tencent/hy3",
        config: portkeyConfig["tencent/hy3"],
    },
    {
        name: "inclusionai/ling-3.2-flash",
        config: portkeyConfig["inclusionai/ling-3.2-flash"],
    },
    {
        name: "inclusionai/ling-3.2-flash:openrouter",
        config: portkeyConfig["inclusionai/ling-3.2-flash:openrouter"],
    },
    {
        name: "inclusionai/ling-3.2-air",
        config: portkeyConfig["inclusionai/ling-3.2-air"],
    },
    {
        name: "inclusionai/lingsante-3.1-air-vl",
        config: portkeyConfig["inclusionai/lingsante-3.1-air-vl"],
    },
    {
        name: "inclusionai/lingsante-3.1-air-vl:openrouter:deepinfra-fp4",
        config: portkeyConfig[
            "inclusionai/lingsante-3.1-air-vl:openrouter:deepinfra-fp4"
        ],
    },
    {
        name: "inclusionai/ling-3.1-flash",
        config: portkeyConfig["inclusionai/ling-3.1-flash"],
        transform: separateNovitaReasoning,
    },
    {
        name: "inclusionai/ling-3.1-flash:vercel:novita",
        config: portkeyConfig["inclusionai/ling-3.1-flash:vercel:novita"],
    },
    {
        name: "inclusionai/ling-3.0-flash-vl",
        config: portkeyConfig["inclusionai/ling-3.0-flash-vl"],
    },
    {
        name: "inclusionai/ling-3.0-flash-vl:openrouter:deepinfra-fp4",
        config: portkeyConfig[
            "inclusionai/ling-3.0-flash-vl:openrouter:deepinfra-fp4"
        ],
    },
    {
        name: "minimax/minimax-m3",
        config: portkeyConfig["accounts/fireworks/models/minimax-m3"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "minimax/minimax-m3:deepinfra",
        config: portkeyConfig["MiniMaxAI/MiniMax-M3"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "minimax/minimax-m3.1-flash",
        config: portkeyConfig["accounts/fireworks/models/minimax-m3p1-flash"],
        transform: fireworksThinkingWithoutCacheControl,
    },
    {
        name: "minimax/minimax-m3.1-flash:vercel:inference-net",
        config: portkeyConfig[
            "minimax/minimax-m3.1-flash:vercel:inference-net"
        ],
    },
    {
        name: "meta/muse-glimmer-30b",
        config: portkeyConfig["meta-models/Muse-Glimmer-30B"],
        transform: fireworksThinking,
    },
    {
        name: "meta/muse-glimmer-30b:openrouter:together",
        config: portkeyConfig["muse-glimmer-openrouter-together"],
        transform: mandatoryReasoning,
    },
    {
        name: "meta/muse-ember",
        config: portkeyConfig["meta/muse-ember"],
    },
    {
        name: "meta/muse-ember:openrouter",
        config: portkeyConfig["meta/muse-ember:openrouter"],
    },
    {
        name: "meta/muse-ember-1.1",
        config: portkeyConfig["meta/muse-ember-1.1"],
    },
    {
        name: "meta/muse-ember-1.1:openrouter",
        config: portkeyConfig["meta/muse-ember-1.1:openrouter"],
    },
    {
        name: "meta/muse-spark-1.2",
        config: portkeyConfig["meta/muse-spark-1.2"],
    },
    {
        name: "moonshotai/kimi-k3.2-flash",
        config: portkeyConfig["moonshotai/kimi-k3.2-flash"],
        // Reasoning is mandatory: an off request becomes `low`.
        transform: reasoningOffAsEffort,
        reasoningEffortMap: noneAndMinimalToLow,
    },
    {
        name: "moonshotai/kimi-k3.2-flash:openrouter",
        config: portkeyConfig["moonshotai/kimi-k3.2-flash:openrouter"],
        // Reasoning is mandatory: an off request becomes `low`.
        transform: reasoningOffAsEffort,
        reasoningEffortMap: noneAndMinimalToLow,
    },
    {
        name: "moonshotai/kimi-k3.1-pro",
        config: portkeyConfig["moonshotai/kimi-k3.1-pro"],
    },
    {
        name: "moonshotai/kimi-k3.1-pro:fireworks",
        config: portkeyConfig["moonshotai/kimi-k3.1-pro:fireworks"],
        transform: pipe(reasoningAsEffort, fireworksThinking),
    },
    {
        name: "moonshotai/kimi-k3.1-pro:vercel",
        config: portkeyConfig["moonshotai/kimi-k3.1-pro:vercel"],
    },
    {
        name: "meta/muse-spark-1.3",
        config: portkeyConfig["meta/muse-spark-1.3"],
    },
    {
        name: "meta/muse-spark-open",
        config: portkeyConfig["accounts/fireworks/models/muse-spark-open"],
        transform: mandatoryReasoningWithoutCacheControl,
    },
    {
        name: "meta/muse-spark-open:vercel:baseten",
        config: portkeyConfig["meta/muse-spark-open:vercel:baseten"],
        transform: mandatoryReasoning,
    },
    {
        name: "meta/muse-wonder-1.0",
        config: portkeyConfig["meta/muse-wonder-1.0"],
        transform: mandatoryReasoning,
    },
    {
        name: "meta/muse-wonder-1.0:openrouter:meta",
        config: portkeyConfig["meta/muse-wonder-1.0:openrouter:meta"],
        transform: mandatoryReasoning,
    },
    {
        name: "meta/llama-3.3-70b-instruct",
        config: portkeyConfig["Llama-3.3-70B-Instruct"],
        // No reasoning mode; Azure 422/400s on reasoning_effort.
        transform: stripReasoning,
    },
    {
        name: "meta/llama-3.3-70b-instruct:deepinfra",
        config: portkeyConfig["meta-llama/Llama-3.3-70B-Instruct-Turbo"],
        transform: stripReasoning,
    },
    {
        name: "meta/llama-4-maverick",
        config: portkeyConfig["Llama-4-Maverick-17B-128E-Instruct-FP8"],
        transform: stripReasoning,
    },
    {
        name: "meta/llama-4-maverick:openrouter:parasail-fp8",
        config: portkeyConfig["meta/llama-4-maverick:openrouter:parasail-fp8"],
        transform: stripReasoning,
    },
    {
        name: "meta/llama-4-scout",
        config: portkeyConfig["meta/llama-4-scout"],
        // No reasoning mode.
        transform: stripReasoning,
    },
    {
        name: "meta/llama-4-scout:deepinfra:priority",
        config: portkeyConfig["llama-scout-deepinfra-priority"],
        transform: stripReasoning,
    },
    {
        name: "mistralai/mistral-large-4",
        config: portkeyConfig["Mistral-Large-4"],
    },
    {
        name: "mistralai/mistral-large-4:mistral",
        config: portkeyConfig["mistral-large-4-direct"],
    },
    {
        name: "mistralai/mistral-large-3",
        config: portkeyConfig["Mistral-Large-3"],
        // Azure deployment 500s on reasoning_effort and rejects developer.
        transform: pipe(stripReasoning, developerToSystem),
    },
    {
        name: "mistralai/mistral-large-3:aws",
        config: portkeyConfig["mistral-large-3-bedrock"],
        transform: stripReasoning,
    },
    {
        name: "qwen/qwen3guard-gen-8b",
        config: portkeyConfig["Qwen3Guard-Gen-8B"],
        // Safety/guard model, no reasoning mode.
        transform: stripReasoning,
    },
];

export const availableModels = models;

export function findModelByName(modelName: string): ModelDefinition | null {
    const directMatch = availableModels.find(
        (model) => model.name === modelName,
    );
    if (directMatch) return directMatch;

    try {
        const resolvedModelName = resolveModelName(modelName);
        return (
            availableModels.find((model) => model.name === resolvedModelName) ||
            null
        );
    } catch {
        return null;
    }
}

/** Whether the resolved model config has a verified direct Responses route. */
export function supportsDirectResponses(modelName: string): boolean {
    const model = findModelByName(modelName);
    if (!model) return false;
    return (
        typeof model.config({ model: model.name }).responsesEndpoint ===
        "string"
    );
}
