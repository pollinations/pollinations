import type { CreateChatCompletionRequest } from "@shared/schemas/openai.ts";
import type { GenerateTextRequestQueryParams } from "@/schemas/text.ts";
import type { ChatMessage, RequestData } from "./types.js";

function normalizeTextSeed(seed: number): number {
    return seed === -1 ? Math.floor(Math.random() * 2147483648) : seed;
}

export function requestsJson(json: unknown, jsonMode: unknown): boolean {
    return (
        Boolean(jsonMode) ||
        json === true ||
        (typeof json === "string" && json.toLowerCase() === "true")
    );
}

/** Whether the caller asked for spoken output, explicitly or via `audio`. */
export function requestsAudioOutput(request: Record<string, unknown>): boolean {
    return (
        request.audio !== undefined ||
        (Array.isArray(request.modalities) &&
            request.modalities.includes("audio"))
    );
}

/** Drop audio fields before sending a request to a model without audio output. */
export function withoutAudioParams<T extends Record<string, unknown>>(
    request: T,
): T {
    if (!("modalities" in request) && !("audio" in request)) return request;
    const { modalities: _modalities, audio: _audio, ...rest } = request;
    return rest as T;
}

/** Caller metadata is for endpoint agents; static and proxy providers reject it. */
export function withoutCallerMetadata<T extends Record<string, unknown>>(
    request: T,
): T {
    if (!("metadata" in request)) return request;
    const { metadata: _metadata, ...rest } = request;
    return rest as T;
}

/**
 * Prompt-cache markers are supported at the documented 5-minute TTL only
 * (`docs/text-generation.md`: "custom cache TTLs are not supported"). The
 * strict `CacheControlSchema` strips `ttl` wherever it parses the marker,
 * but unknown message keys (`content_blocks`) and unknown content-part
 * types ride the schema's passthrough branches into the provider request —
 * and the gateway forwards assistant content items verbatim, so an
 * assistant-turn marker with `ttl: "1h"` reaches Anthropic, which bills
 * the platform the 1-hour write (2x base) while the caller pays the
 * 5-minute rate (1.25x). `/v1/messages` already rewrites every marker to
 * `{type: "ephemeral"}` (`messages/translate.ts`); the chat surface does
 * the same here so the no-custom-TTL contract holds platform-side.
 */
function normalizeCacheControlMarkers<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map(normalizeCacheControlMarkers) as T;
    }
    if (value !== null && typeof value === "object") {
        const normalized: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(
            value as Record<string, unknown>,
        )) {
            normalized[key] =
                key === "cache_control" &&
                child !== null &&
                typeof child === "object"
                    ? { type: "ephemeral" }
                    : normalizeCacheControlMarkers(child);
        }
        return normalized as T;
    }
    return value;
}

export function getChatRequestData(
    body: CreateChatCompletionRequest & Record<string, unknown>,
): RequestData {
    const {
        safe: _safe,
        system,
        json,
        jsonMode,
        thinking: _thinking,
        thinking_budget: _thinkingBudget,
        // The route's config, processing tier, upstream routing, presets and
        // plugins decide which provider runs the request and what it costs,
        // so only the route and its transform set them.
        modelConfig: _modelConfig,
        service_tier: _serviceTier,
        provider: _provider,
        providerOptions: _providerOptions,
        models: _models,
        preset: _preset,
        plugins: _plugins,
        ...requestData
    } = body;
    const messages = [
        ...(typeof system === "string" && system
            ? [{ role: "system", content: system }]
            : []),
        ...requestData.messages,
    ] as ChatMessage[];
    const seed =
        requestData.seed == null
            ? {}
            : { seed: normalizeTextSeed(requestData.seed) };
    const responseFormat =
        !requestData.response_format && requestsJson(json, jsonMode)
            ? { response_format: { type: "json_object" } as const }
            : {};

    return {
        ...requestData,
        ...seed,
        ...responseFormat,
        messages: normalizeCacheControlMarkers(messages),
    } as RequestData;
}

export function getSimpleTextRequestData(
    prompt: string,
    model: string,
    query: GenerateTextRequestQueryParams,
): RequestData {
    const {
        safe: _safe,
        system,
        json,
        model: _requestedModel,
        ...options
    } = query;
    const messages: ChatMessage[] = [
        ...(system ? [{ role: "system", content: system }] : []),
        { role: "user", content: prompt },
    ];

    return {
        ...options,
        model,
        messages,
        ...(options.seed !== undefined
            ? { seed: normalizeTextSeed(options.seed) }
            : {}),
        ...(json ? { response_format: { type: "json_object" } } : {}),
    };
}
