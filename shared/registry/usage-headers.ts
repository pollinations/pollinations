import type { Usage, UsageType } from "./registry.ts";

/**
 * Mapping from Usage field names to HTTP header names
 */
export const USAGE_TYPE_HEADERS: Record<UsageType, string> = {
    promptTextTokens: "x-usage-prompt-text-tokens",
    promptCachedTokens: "x-usage-prompt-cached-tokens",
    promptCacheWriteTokens: "x-usage-prompt-cache-write-tokens",
    promptAudioTokens: "x-usage-prompt-audio-tokens",
    promptAudioSeconds: "x-usage-prompt-audio-seconds",
    promptImageTokens: "x-usage-prompt-image-tokens",
    promptVideoTokens: "x-usage-prompt-video-tokens",
    promptVideoSeconds: "x-usage-prompt-video-seconds",
    completionTextTokens: "x-usage-completion-text-tokens",
    completionReasoningTokens: "x-usage-completion-reasoning-tokens",
    completionAudioTokens: "x-usage-completion-audio-tokens",
    completionAudioSeconds: "x-usage-completion-audio-seconds",
    completionImageTokens: "x-usage-completion-image-tokens",
    completionVideoSeconds: "x-usage-completion-video-seconds",
    completionVideoTokens: "x-usage-completion-video-tokens",
};

export const USAGE_MISSING_HEADER = "x-usage-missing";

/** Internal worker header for response-derived prompt-cache pricing. */
export const PROMPT_CACHE_TYPE_HEADER = "x-usage-prompt-cache-type";

/** Provider billing units are independent of generated media duration. */
export const PROVIDER_BILLING_HEADERS = {
    units: "x-usage-provider-billable-units",
    unitCost: "x-usage-provider-unit-cost",
} as const;

/** Alibaba reports `ephemeral` only when an explicit prompt-cache read served. */
export function hasExplicitPromptCacheHit(usage: unknown): boolean {
    if (!usage || typeof usage !== "object") return false;
    const value = usage as {
        prompt_tokens_details?: { cache_type?: unknown } | null;
        input_tokens_details?: { cache_type?: unknown } | null;
    };
    return (
        value.prompt_tokens_details?.cache_type === "ephemeral" ||
        value.input_tokens_details?.cache_type === "ephemeral"
    );
}

export const OPENAI_CHAT_USAGE_TYPES = [
    "promptTextTokens",
    "promptCachedTokens",
    "promptCacheWriteTokens",
    "promptAudioTokens",
    "promptImageTokens",
    "completionTextTokens",
    "completionReasoningTokens",
    "completionAudioTokens",
] as const satisfies readonly UsageType[];

export type OpenAIChatUsageType = (typeof OPENAI_CHAT_USAGE_TYPES)[number];

export const OPENAI_CHAT_USAGE_PATHS: Record<
    OpenAIChatUsageType,
    readonly string[]
> = {
    promptTextTokens: ["prompt_tokens"],
    promptCachedTokens: [
        "prompt_tokens_details.cached_tokens",
        "cache_read_input_tokens",
    ],
    promptCacheWriteTokens: [
        "prompt_tokens_details.cache_write_tokens",
        "prompt_tokens_details.cache_creation_input_tokens",
        "cache_creation_input_tokens",
    ],
    promptAudioTokens: ["prompt_tokens_details.audio_tokens"],
    promptImageTokens: ["prompt_tokens_details.image_tokens"],
    completionTextTokens: ["completion_tokens"],
    completionReasoningTokens: ["completion_tokens_details.reasoning_tokens"],
    completionAudioTokens: ["completion_tokens_details.audio_tokens"],
};

export type OpenAIImageUsage = {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    input_tokens_details: {
        text_tokens: number;
        image_tokens: number;
    };
};

export const OPENAI_EMBEDDING_USAGE_PATHS = {
    promptTextTokens: ["prompt_tokens"],
} as const satisfies Partial<Record<UsageType, readonly string[]>>;

export type OpenAIEmbeddingUsage = {
    prompt_tokens: number;
    total_tokens: number;
};

export function getOpenAIEmbeddingUsage(
    value: unknown,
): OpenAIEmbeddingUsage | null {
    if (!value || typeof value !== "object" || !("usage" in value)) {
        return null;
    }
    const usage = value.usage;
    if (
        !usage ||
        typeof usage !== "object" ||
        !("prompt_tokens" in usage) ||
        !isTokenCount(usage.prompt_tokens) ||
        !("total_tokens" in usage) ||
        !isTokenCount(usage.total_tokens) ||
        usage.total_tokens !== usage.prompt_tokens
    ) {
        return null;
    }
    return usage as OpenAIEmbeddingUsage;
}

export function getOpenAIImageUsage(value: unknown): OpenAIImageUsage | null {
    if (!value || typeof value !== "object" || !("usage" in value)) {
        return null;
    }
    const usage = value.usage;
    if (!usage || typeof usage !== "object") return null;
    const details =
        "input_tokens_details" in usage
            ? usage.input_tokens_details
            : undefined;
    if (!details || typeof details !== "object") return null;
    if (
        !("input_tokens" in usage) ||
        !isTokenCount(usage.input_tokens) ||
        !("output_tokens" in usage) ||
        !isTokenCount(usage.output_tokens) ||
        !("total_tokens" in usage) ||
        !isTokenCount(usage.total_tokens) ||
        !("text_tokens" in details) ||
        !isTokenCount(details.text_tokens) ||
        !("image_tokens" in details) ||
        !isTokenCount(details.image_tokens)
    ) {
        return null;
    }
    if (
        usage.input_tokens !== details.text_tokens + details.image_tokens ||
        usage.total_tokens !== usage.input_tokens + usage.output_tokens
    ) {
        return null;
    }
    return usage as OpenAIImageUsage;
}

export function usageToOpenAIImageUsage(usage: Usage): OpenAIImageUsage {
    const inputTextTokens =
        (usage.promptTextTokens ?? 0) +
        (usage.promptCachedTokens ?? 0) +
        (usage.promptCacheWriteTokens ?? 0);
    const inputImageTokens = usage.promptImageTokens ?? 0;
    const inputTokens = inputTextTokens + inputImageTokens;
    const outputTokens =
        (usage.completionTextTokens ?? 0) + (usage.completionImageTokens ?? 0);
    return {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        input_tokens_details: {
            text_tokens: inputTextTokens,
            image_tokens: inputImageTokens,
        },
    };
}

/** Internal worker header carrying the served fallback candidate index. */
export const FALLBACK_TARGET_HEADER = "x-fallback-target";

/**
 * Our id for the model that served the request. Authoritative over any name a
 * provider reports for itself, which for a community endpoint is its upstream's
 * name rather than the listing anyone can act on.
 */
export const MODEL_USED_HEADER = "x-model-used";

/** The canonical model requested, after alias resolution. */
export const MODEL_REQUESTED_HEADER = "x-model-requested";

/**
 * Convert OpenAI usage format to Usage format.
 *
 * The OpenAI spec defines `completion_tokens` (and `prompt_tokens`) as the
 * inclusive grand total, with `*_details` subcategories that sum into it.
 * Some providers violate or extend this: Grok/xAI reasoning can report
 * reasoning as an additive counter separate from completion_tokens. Others
 * have returned inconsistent inclusive details greater than the headline
 * count, which we cap to avoid impossible negative usage.
 *
 * We detect the convention per-row from `total_tokens`. If total_tokens is
 * prompt + completion, details are inclusive subcategories. If total_tokens
 * includes detail counters beyond prompt + completion, only the matching
 * detail bucket is additive and the related top-level count is already the
 * visible-text count.
 */
export function openaiUsageToUsage(openaiUsage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: {
        cached_tokens?: number | null;
        cache_write_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
        audio_tokens?: number | null;
        image_tokens?: number | null;
        video_tokens?: number | null;
    } | null;
    cached_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    reasoning_tokens?: number | null;
    completion_tokens_details?: {
        reasoning_tokens?: number | null;
        audio_tokens?: number | null;
        image_tokens?: number | null;
        accepted_prediction_tokens?: number | null;
        rejected_prediction_tokens?: number | null;
    } | null;
}): Usage {
    const promptTokens = toNonNegativeTokens(openaiUsage.prompt_tokens);
    const completionTokens = toNonNegativeTokens(openaiUsage.completion_tokens);
    const totalTokens = toNonNegativeTokens(openaiUsage.total_tokens);

    const promptCachedTokens =
        toNonNegativeTokens(openaiUsage.prompt_tokens_details?.cached_tokens) ||
        toNonNegativeTokens(openaiUsage.cached_input_tokens) ||
        toNonNegativeTokens(openaiUsage.cache_read_input_tokens);
    const promptCacheWriteTokens = toNonNegativeTokens(
        openaiUsage.prompt_tokens_details?.cache_write_tokens ??
            openaiUsage.prompt_tokens_details?.cache_creation_input_tokens ??
            openaiUsage.cache_creation_input_tokens,
    );
    const promptDetails = [
        promptCachedTokens,
        promptCacheWriteTokens,
        toNonNegativeTokens(openaiUsage.prompt_tokens_details?.audio_tokens),
        toNonNegativeTokens(openaiUsage.prompt_tokens_details?.image_tokens),
        toNonNegativeTokens(openaiUsage.prompt_tokens_details?.video_tokens),
    ];

    const rawCompletionReasoningTokens =
        toNonNegativeTokens(
            openaiUsage.completion_tokens_details?.reasoning_tokens,
        ) || toNonNegativeTokens(openaiUsage.reasoning_tokens);
    const completionDetails = [
        toNonNegativeTokens(
            openaiUsage.completion_tokens_details?.accepted_prediction_tokens,
        ),
        toNonNegativeTokens(
            openaiUsage.completion_tokens_details?.rejected_prediction_tokens,
        ),
        toNonNegativeTokens(
            openaiUsage.completion_tokens_details?.audio_tokens,
        ),
        toNonNegativeTokens(
            openaiUsage.completion_tokens_details?.image_tokens,
        ),
        rawCompletionReasoningTokens,
    ];

    const promptDetailTokens = sumTokens(promptDetails);
    const completionDetailTokens = sumTokens(completionDetails);
    const { promptDetailsAreAdditive, completionDetailsAreAdditive } =
        detectUsageConvention(
            {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: totalTokens,
            },
            promptDetailTokens,
            completionDetailTokens,
            rawCompletionReasoningTokens,
        );

    const cappedPromptDetails = promptDetailsAreAdditive
        ? promptDetails
        : capDetailsToTotal(promptTokens, promptDetails);
    const cappedCompletionDetails = completionDetailsAreAdditive
        ? completionDetails
        : capDetailsToTotal(completionTokens, completionDetails);

    const promptTextTokens = promptDetailsAreAdditive
        ? promptTokens
        : Math.max(0, promptTokens - sumTokens(cappedPromptDetails));

    const completionTextTokens = completionDetailsAreAdditive
        ? completionTokens
        : Math.max(0, completionTokens - sumTokens(cappedCompletionDetails));

    const [
        cappedPromptCachedTokens,
        cappedPromptCacheWriteTokens,
        promptAudioTokens,
        promptImageTokens,
        promptVideoTokens,
    ] = cappedPromptDetails;
    const [
        ,
        ,
        completionAudioTokens,
        completionImageTokens,
        completionReasoningTokens,
    ] = cappedCompletionDetails;

    return {
        promptTextTokens,
        promptCachedTokens: cappedPromptCachedTokens,
        promptCacheWriteTokens: cappedPromptCacheWriteTokens,
        promptAudioTokens,
        promptImageTokens,
        promptVideoTokens,
        completionTextTokens,
        completionAudioTokens,
        completionImageTokens,
        completionReasoningTokens,
    };
}

/** Convert OpenAI Responses token accounting into the shared billing shape. */
export function responsesUsageToUsage(responsesUsage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    input_tokens_details?: {
        cached_tokens?: number | null;
        cache_write_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
        audio_tokens?: number | null;
        image_tokens?: number | null;
        video_tokens?: number | null;
    } | null;
    output_tokens_details?: {
        reasoning_tokens?: number | null;
        audio_tokens?: number | null;
        image_tokens?: number | null;
        accepted_prediction_tokens?: number | null;
        rejected_prediction_tokens?: number | null;
    } | null;
}): Usage {
    return openaiUsageToUsage({
        prompt_tokens: responsesUsage.input_tokens,
        completion_tokens: responsesUsage.output_tokens,
        total_tokens: responsesUsage.total_tokens,
        prompt_tokens_details: responsesUsage.input_tokens_details,
        completion_tokens_details: responsesUsage.output_tokens_details,
    });
}

export function openaiImageUsageToUsage(usage: OpenAIImageUsage): Usage {
    return {
        promptTextTokens: usage.input_tokens_details.text_tokens,
        promptImageTokens: usage.input_tokens_details.image_tokens,
        completionImageTokens: usage.output_tokens,
    };
}

function isTokenCount(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
}

function sumTokens(tokens: readonly number[]): number {
    return tokens.reduce((sum, token) => sum + token, 0);
}

function toNonNegativeTokens(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : 0;
}

function capDetailsToTotal(totalTokens: number, details: number[]): number[] {
    let remaining = toNonNegativeTokens(totalTokens);
    return details.map((token) => {
        const capped = Math.min(toNonNegativeTokens(token), remaining);
        remaining -= capped;
        return capped;
    });
}

function detectUsageConvention(
    openaiUsage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
    },
    promptDetailTokens: number,
    completionDetailTokens: number,
    completionReasoningTokens: number,
): {
    promptDetailsAreAdditive: boolean;
    completionDetailsAreAdditive: boolean;
} {
    const topLevelTotal =
        openaiUsage.prompt_tokens + openaiUsage.completion_tokens;
    const additiveDetails = openaiUsage.total_tokens - topLevelTotal;

    if (additiveDetails <= 0) {
        return {
            promptDetailsAreAdditive: false,
            completionDetailsAreAdditive: false,
        };
    }

    if (additiveDetails === promptDetailTokens + completionDetailTokens) {
        return {
            promptDetailsAreAdditive: promptDetailTokens > 0,
            completionDetailsAreAdditive: completionDetailTokens > 0,
        };
    }

    // Known additive Grok/xAI rows expose the extra total as reasoning tokens.
    if (
        completionReasoningTokens > 0 &&
        additiveDetails === completionReasoningTokens
    ) {
        return {
            promptDetailsAreAdditive: false,
            completionDetailsAreAdditive: true,
        };
    }

    const promptOnly =
        additiveDetails === promptDetailTokens &&
        promptDetailTokens !== completionDetailTokens;
    const completionOnly =
        additiveDetails === completionDetailTokens &&
        promptDetailTokens !== completionDetailTokens;

    return {
        promptDetailsAreAdditive: promptOnly,
        completionDetailsAreAdditive: completionOnly,
    };
}

/**
 * Build usage tracking headers from Usage object
 * Returns headers with x-usage-* prefix for all non-zero usage types
 */
export function buildUsageHeaders(
    modelUsed: string,
    usage?: Usage,
): Record<string, string> {
    const headers: Record<string, string> = {
        [MODEL_USED_HEADER]: modelUsed,
    };

    if (!usage) {
        headers[USAGE_MISSING_HEADER] = "true";
        return headers;
    }

    for (const [usageType, headerName] of Object.entries(USAGE_TYPE_HEADERS)) {
        const value = usage[usageType as UsageType];
        if (value && value > 0) {
            headers[headerName] = String(value);
        }
    }

    return headers;
}

/**
 * Parse usage headers back to Usage object
 */
export function parseUsageHeaders(
    headers: Headers | Record<string, string>,
): Usage {
    const usage: Usage = {};

    const getHeader = (name: string) =>
        headers instanceof Headers ? headers.get(name) : headers[name];

    for (const [usageType, headerName] of Object.entries(USAGE_TYPE_HEADERS)) {
        const value = getHeader(headerName);
        if (value) {
            // buildUsageHeaders writes String(number), and Number() is its
            // exact inverse: integer token counts and fractional units
            // (seconds, megapixels) parse alike. Ignore non-finite or
            // non-positive values so malformed headers cannot poison billing.
            const parsed = Number(value);
            if (Number.isFinite(parsed) && parsed > 0) {
                usage[usageType as UsageType] = parsed;
            }
        }
    }

    return usage;
}

/**
 * Helper for audio/TTS services: create TokenUsage with audio tokens (characters)
 * ElevenLabs bills by character count, so we use completionAudioTokens
 */
export function createAudioTokenUsage(completionAudioTokens: number): Usage {
    return {
        completionAudioTokens,
    };
}

/**
 * Helper for audio transcription (Whisper): create Usage with audio seconds
 * Used for duration-based billing (e.g., OVH Whisper at $0.0000445/sec)
 */
export function createAudioSecondsUsage(promptAudioSeconds: number): Usage {
    return {
        promptAudioSeconds,
    };
}

/**
 * Helper for music generation: create Usage with completion audio seconds
 * Used for duration-based billing (e.g., ElevenLabs Music at $0.005/sec)
 */
export function createCompletionAudioSecondsUsage(
    completionAudioSeconds: number,
): Usage {
    return {
        completionAudioSeconds,
    };
}
