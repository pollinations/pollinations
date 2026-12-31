import type { CreateChatCompletionRequest } from "@shared/schemas/openai.ts";
import type { GenerateTextRequestQueryParams } from "@/schemas/text.ts";
import type { ChatMessage, GatewayOptions, RequestData } from "./types.js";
import { isPlainObject } from "./utils/objectCleaners.js";

// Require every gateway setting to be filtered in both directions. Unknown
// provider-specific JSON fields still pass through unchanged.
const gatewayKeys = Object.keys({
    modelDef: true,
    modelConfig: true,
    requestedModel: true,
    additionalHeaders: true,
    userApiKey: true,
    portkeyGatewayUrl: true,
    responsesFetcher: true,
    normalizeFinishReasonAtTokenLimit: true,
} satisfies Record<keyof GatewayOptions, true>);

export function withoutGatewayOptions<T extends Record<string, unknown>>(
    options: T,
) {
    const clean = { ...options };
    for (const key of gatewayKeys) delete clean[key];
    return clean;
}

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
 * Cache markers keep the documented 5-minute TTL only, as on `/v1/messages`.
 * Passthrough fields (top-level `cache_control`, assistant `content_blocks`,
 * unknown part types) reach Claude verbatim, where `ttl: "1h"` costs 2x input
 * but bills as 1.25x.
 */
function withoutCacheTtl<T>(value: T): T {
    if (Array.isArray(value)) return value.map(withoutCacheTtl) as T;
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
            key,
            key === "cache_control" &&
            isPlainObject(child) &&
            child.type === "ephemeral"
                ? { type: "ephemeral" }
                : withoutCacheTtl(child),
        ]),
    ) as T;
}

export function getChatRequestData(
    body: CreateChatCompletionRequest & Record<string, unknown>,
): RequestData {
    const {
        safe: _safe,
        system,
        json,
        jsonMode,
        thinking,
        thinking_budget: _thinkingBudget,
        // The route sets usage reporting, pricing and provider selection.
        stream_options: _streamOptions,
        service_tier: _serviceTier,
        provider: _provider,
        providerOptions: _providerOptions,
        models: _models,
        preset: _preset,
        plugins: _plugins,
        ...requestData
    } = withoutGatewayOptions(body);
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

    return withoutCacheTtl({
        ...requestData,
        ...seed,
        ...responseFormat,
        ...((thinking as { type?: unknown } | null | undefined)?.type ===
            "adaptive" && { adaptiveThinking: true }),
        messages,
    }) as RequestData;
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
