import type { ApiKeyType } from "../auth/api-key-creation.ts";
import type { CommunityEndpointRuntime } from "../community-endpoints.ts";
import {
    effectiveRates,
    type PriceDefinition,
    type Usage,
} from "../registry/registry.ts";
import type { ContentFilterResult } from "./openai.ts";

export type EventType =
    | "generate.text"
    | "generate.image"
    | "generate.audio"
    | "generate.embedding"
    | "generate.realtime";

export type TinybirdEventType =
    | EventType
    | "mcp.call"
    | "sandbox.lease"
    | "safety.scan";

// Plain TypeScript type for Tinybird events (no D1 table - events sent directly to Tinybird)
export type TinybirdEvent = {
    id: string;

    // Request
    requestId: string;
    // Set on generations made with a run token: the requestId of the call that
    // minted it. Groups one agent call's model steps and tool calls; the parent
    // row is free, so a run costs the sum over its children.
    parentRequestId?: string;
    // The provider's own ID for the call (Azure: apim-request-id), so a request
    // the provider names in a support or abuse notice maps to an account.
    upstreamRequestId?: string;
    requestPath?: string;
    requestedOutputLimit?: number;
    effectiveOutputLimit?: number;
    requestedReasoningEffort?: string;
    effectiveReasoningEffort?: string;
    chatFinishReason?: string;
    chatHasOutput?: boolean;
    chatHasToolCall?: boolean;
    reasoningExhausted?: boolean;
    startTime: Date;
    endTime?: Date;
    responseTime?: number;
    /** Duration of this upstream attempt, excluding earlier attempts. */
    attemptResponseTime?: number;
    responseStatus?: number;
    environment?: string;
    eventType: TinybirdEventType;

    // Cache identity is emitted only for requests that reached cache-backed
    // generation handling. The key is SHA-256 hashed before ingestion.
    cacheHit?: boolean;
    cacheType?: string;
    cacheKey?: string;

    // User
    userId?: string;
    userTier?: string;

    // API Key
    apiKeyId?: string;
    apiKeyName?: string;
    apiKeyType?: ApiKeyType;
    apiKeyCreatedVia?: string;
    apiKeyCreatedForApp?: string;
    apiKeyCreatedForUserId?: string;
    apiKeyClientId?: string;
    apiKeyCreatedById?: string;
    apiKeyOriginAppId?: string;
    polliClientVersion?: string;

    // Meter
    selectedMeterId?: string;
    selectedMeterSlug?: string;
    balances?: Record<string, number>;

    // Billing adjustments (search/tool fees). Keyed by versioned rule id
    // (e.g. "google.gemini_3.search_query.v1"). Left undefined when the request
    // had no adjustments so ClickHouse's DEFAULT map() fills them; a literal {}
    // would serialize on every event since removeUnset only strips null/undefined.
    adjustmentCosts?: Record<string, number>; // rule id → USD cost
    adjustmentUnits?: Record<string, number>; // rule id → units charged (fractional-capable)

    // Network
    ipSubnet?: string;
    ipHash?: string;

    // Model
    /** Caller input, which may be an alias. */
    modelRequested?: string | null;
    /** Canonical public model requested, before fallback. */
    resolvedModelRequested?: string;
    /** Resolved request's listing type at execution time, not today's catalog. */
    communityEndpointType?: CommunityEndpointRuntime["type"];
    /** The requested model was owner-only; public stats skip the row. */
    privateModel?: boolean;
    /** The serving model was owner-only; public stats count the row but don't name the route. */
    privateRoute?: boolean;
    /** Exact registry ID attempted: the primary or a fallback, on success or failure. */
    modelUsed?: string;
    modelProviderUsed?: string;
    /** Named conditional pricing sheet selected for this billed request. */
    costVariant?: string;
    /** True when Portkey served from a non-primary fallback target. */
    fallbackUsed?: boolean;
    /**
     * True on the row that says how the request ENDED; false on a row recording
     * one upstream call that was moved on from.
     *
     * About grain, not about fallback. This table used to be exactly one row per
     * request and every consumer relies on that, so counting requests means
     * counting these. A request that failed over emits one row per call it made,
     * and only the last of them is the outcome. Rows where this is false carry
     * the per-call detail: which model was tried, and how it failed.
     *
     * Defaults to true, matching every row written before fallback existed.
     */
    isFinal?: boolean;
    isBilledUsage: boolean;

    // Pricing
    tokenPricePromptText: number;
    tokenPricePromptCached: number;
    tokenPricePromptCacheWrite: number;
    tokenPricePromptAudio: number;
    tokenPricePromptAudioSeconds: number;
    tokenPricePromptVideoSeconds: number;
    tokenPricePromptImage: number;
    tokenPricePromptVideo: number;
    tokenPriceCompletionText: number;
    tokenPriceCompletionReasoning: number;
    tokenPriceCompletionAudio: number;
    tokenPriceCompletionAudioSeconds: number;
    tokenPriceCompletionImage: number;
    tokenPriceCompletionVideoSeconds: number;
    tokenPriceCompletionVideoTokens: number;

    // Usage
    tokenCountPromptText: number;
    tokenCountPromptAudio: number;
    tokenCountPromptCached: number;
    tokenCountPromptCacheWrite: number;
    tokenCountPromptImage: number;
    tokenCountPromptVideo: number;
    tokenCountCompletionText: number;
    tokenCountCompletionReasoning: number;
    tokenCountCompletionAudio: number;
    tokenCountCompletionImage: number;
    tokenCountCompletionVideoSeconds: number;
    tokenCountCompletionVideoTokens: number;
    tokenCountPromptAudioSeconds: number;
    tokenCountPromptVideoSeconds: number;
    tokenCountCompletionAudioSeconds: number;

    // Totals
    totalCost: number;
    totalPrice: number;
    devPrice?: number;
    markupRate?: number;
    communityModelRewardUserId?: string;
    communityModelRewardRate?: number;
    communityModelRewardAmount?: number;

    // Prompt Moderation
    moderationPromptHateSeverity?: string;
    moderationPromptSelfHarmSeverity?: string;
    moderationPromptSexualSeverity?: string;
    moderationPromptViolenceSeverity?: string;
    moderationPromptJailbreakDetected?: boolean;

    // Completion Moderation
    moderationCompletionHateSeverity?: string;
    moderationCompletionSelfHarmSeverity?: string;
    moderationCompletionSexualSeverity?: string;
    moderationCompletionViolenceSeverity?: string;
    moderationCompletionProtectedMaterialCodeDetected?: boolean;
    moderationCompletionProtectedMaterialTextDetected?: boolean;

    // Error
    upstreamStatus?: number;
    errorResponseCode?: string;
    errorSource?: string;
    errorMessage?: string;
};

export type GenerationEventPriceParams = {
    tokenPricePromptText: number;
    tokenPricePromptCached: number;
    tokenPricePromptCacheWrite: number;
    tokenPricePromptAudio: number;
    tokenPricePromptAudioSeconds: number;
    tokenPricePromptVideoSeconds: number;
    tokenPricePromptImage: number;
    tokenPricePromptVideo: number;
    tokenPriceCompletionText: number;
    tokenPriceCompletionReasoning: number;
    tokenPriceCompletionAudio: number;
    tokenPriceCompletionAudioSeconds: number;
    tokenPriceCompletionImage: number;
    tokenPriceCompletionVideoSeconds: number;
    tokenPriceCompletionVideoTokens: number;
};

export type GenerationEventUsageParams = {
    tokenCountPromptText: number;
    tokenCountPromptCached: number;
    tokenCountPromptCacheWrite: number;
    tokenCountPromptAudio: number;
    tokenCountPromptImage: number;
    tokenCountPromptVideo: number;
    tokenCountCompletionText: number;
    tokenCountCompletionReasoning: number;
    tokenCountCompletionAudio: number;
    tokenCountCompletionImage: number;
    tokenCountCompletionVideoSeconds: number;
    tokenCountCompletionVideoTokens: number;
    tokenCountPromptAudioSeconds: number;
    tokenCountPromptVideoSeconds: number;
    tokenCountCompletionAudioSeconds: number;
};

export function priceToEventParams(
    priceDefinition?: PriceDefinition,
): GenerationEventPriceParams {
    // The cached and cache-write rates the lines were billed at.
    const billed = priceDefinition && effectiveRates(priceDefinition);
    // biome-ignore format: custom formatting
    // Rates are now just numbers (DPT), not objects with .rate property
    return {
        tokenPricePromptText: 
            priceDefinition?.promptTextTokens || 0,
        tokenPricePromptCached: 
            billed?.promptCachedTokens || 0,
        tokenPricePromptCacheWrite:
            billed?.promptCacheWriteTokens || 0,
        tokenPricePromptAudio: 
            priceDefinition?.promptAudioTokens || 0,
        tokenPricePromptAudioSeconds:
            priceDefinition?.promptAudioSeconds || 0,
        tokenPricePromptVideoSeconds:
            priceDefinition?.promptVideoSeconds || 0,
        tokenPricePromptImage:
            priceDefinition?.promptImageTokens ??
            priceDefinition?.promptTextTokens ??
            0,
        tokenPricePromptVideo:
            priceDefinition?.promptVideoTokens || 0,
        tokenPriceCompletionText:
            priceDefinition?.completionTextTokens || 0,
        tokenPriceCompletionReasoning:
            priceDefinition?.completionReasoningTokens ??
            priceDefinition?.completionTextTokens ??
            0,
        tokenPriceCompletionAudio:
            priceDefinition?.completionAudioTokens || 0,
        tokenPriceCompletionAudioSeconds:
            priceDefinition?.completionAudioSeconds || 0,
        tokenPriceCompletionImage:
            priceDefinition?.completionImageTokens || 0,
        tokenPriceCompletionVideoSeconds:
            priceDefinition?.completionVideoSeconds || 0,
        tokenPriceCompletionVideoTokens:
            priceDefinition?.completionVideoTokens || 0,
    };
}

export function usageToEventParams(usage?: Usage): GenerationEventUsageParams {
    return {
        tokenCountPromptText: usage?.promptTextTokens || 0,
        tokenCountPromptCached: usage?.promptCachedTokens || 0,
        tokenCountPromptCacheWrite: usage?.promptCacheWriteTokens || 0,
        tokenCountPromptAudio: usage?.promptAudioTokens || 0,
        tokenCountPromptVideoSeconds: usage?.promptVideoSeconds || 0,
        tokenCountPromptImage: usage?.promptImageTokens || 0,
        tokenCountPromptVideo: usage?.promptVideoTokens || 0,
        tokenCountCompletionText: usage?.completionTextTokens || 0,
        tokenCountCompletionReasoning: usage?.completionReasoningTokens || 0,
        tokenCountCompletionAudio: usage?.completionAudioTokens || 0,
        tokenCountCompletionImage: usage?.completionImageTokens || 0,
        tokenCountCompletionVideoSeconds: usage?.completionVideoSeconds || 0,
        tokenCountCompletionVideoTokens: usage?.completionVideoTokens || 0,
        tokenCountPromptAudioSeconds: usage?.promptAudioSeconds || 0,
        tokenCountCompletionAudioSeconds: usage?.completionAudioSeconds || 0,
    };
}

export type GenerationEventContentFilterParams = {
    // prompt filter results
    moderationPromptHateSeverity?: string;
    moderationPromptSelfHarmSeverity?: string;
    moderationPromptSexualSeverity?: string;
    moderationPromptViolenceSeverity?: string;
    moderationPromptJailbreakDetected?: boolean;
    // completion filter results
    moderationCompletionHateSeverity?: string;
    moderationCompletionSelfHarmSeverity?: string;
    moderationCompletionSexualSeverity?: string;
    moderationCompletionViolenceSeverity?: string;
    moderationCompletionProtectedMaterialTextDetected?: boolean;
    moderationCompletionProtectedMaterialCodeDetected?: boolean;
};

export function contentFilterResultsToEventParams({
    promptFilterResults,
    completionFilterResults,
}: {
    promptFilterResults: ContentFilterResult;
    completionFilterResults: ContentFilterResult;
}): GenerationEventContentFilterParams {
    // biome-ignore format: custom formatting
    return {
        // prompt filter results
        moderationPromptHateSeverity: 
            promptFilterResults?.hate?.severity,
        moderationPromptSelfHarmSeverity:
            promptFilterResults?.self_harm?.severity,
        moderationPromptSexualSeverity: 
            promptFilterResults?.sexual?.severity,
        moderationPromptViolenceSeverity:
            promptFilterResults?.violence?.severity,
        moderationPromptJailbreakDetected:
            promptFilterResults?.jailbreak?.detected,
        // completion filter results
        moderationCompletionHateSeverity:
            completionFilterResults?.hate?.severity,
        moderationCompletionSelfHarmSeverity:
            completionFilterResults?.self_harm?.severity,
        moderationCompletionSexualSeverity:
            completionFilterResults?.sexual?.severity,
        moderationCompletionViolenceSeverity:
            completionFilterResults?.violence?.severity,
        moderationCompletionProtectedMaterialTextDetected:
            completionFilterResults?.protected_material_text?.detected,
        moderationCompletionProtectedMaterialCodeDetected:
            completionFilterResults?.protected_material_code?.detected,
    };
}
