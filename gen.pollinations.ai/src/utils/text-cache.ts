/**
 * Text caching utilities for gen.pollinations.ai
 * Adapted from gen.pollinations.ai/cloudflare-cache
 * Following the "thin proxy" design principle - keeping logic simple and minimal
 */

import type { Logger } from "@logtape/logtape";
import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { chatCompletionChoiceError } from "@shared/http/chat-completion-error.ts";
import {
    putGenerationResult,
    refreshR2ObjectTtl,
    retryTransientR2,
} from "@shared/r2-storage.ts";
import {
    parseSafeFeatures,
    SAFETY_HEADER_NAME,
    type SafetyFeature,
} from "@shared/schemas/safety.ts";
import { createParser } from "eventsource-parser";
import stableStringify from "fast-json-stable-stringify";
import type { Context } from "hono";
import { parseBooleanLike } from "@/util.ts";

// Parameters to exclude from cache key (auth + cache control). "stream" is
// excluded because the streaming distinction is already captured by
// STREAM_CACHE_VERSION below: an explicit "stream": false (or null, or a
// ?stream=false query) must not fork the entry and bill a second generation.
const EXCLUDED_PARAMS = ["key", "no-cache", "stream"];
const CACHED_HEADER_NAMES = new Set([
    "x-fallback-target",
    "x-model-used",
    "x-pollinations-response-format",
    "x-tts-voice",
]);
const CACHED_HEADER_PREFIXES = ["x-usage-", "x-moderation-", "x-safety-"];
const SAFETY_CACHE_VERSION = "bedrock-input-v1";
// Part of every stream key since #16911; changing it orphans all cached streams.
const STREAM_CACHE_VERSION = "stream-output-v1";
// Older Chat entries can contain partial completions marked as failed.
const CHAT_COMPLETION_CACHE_VERSION = "chat-completion-v2";

/**
 * Streams are not coordinated, so skipping their write only drops the cache
 * entry. Cacheable non-streaming results are delivered through R2.
 */
function isStreamingErrorResponse(body: Uint8Array): boolean {
    const text = new TextDecoder().decode(body);
    // Preserve the existing fail-closed guard even for error events with no data.
    if (/(?:^|[\r\n])event:\s*error(?:[\r\n]|$)/m.test(text)) return true;
    let failed = false;
    const parser = createParser({
        onEvent(message) {
            if (message.event === "error") {
                failed = true;
                return;
            }
            try {
                const event = JSON.parse(message.data);
                failed ||= Boolean(
                    (event && typeof event === "object" && "error" in event) ||
                        chatCompletionChoiceError(event),
                );
            } catch {
                // Non-JSON events (including [DONE]) are not error payloads.
            }
        },
    });
    parser.feed(`${text}\n\n`);
    parser.reset({ consume: true });
    return failed;
}

function hasActiveSafety(value: unknown): boolean {
    return (
        parseSafeFeatures(value as string | boolean | undefined | null).size > 0
    );
}

/**
 * Generate a cache key for the request using SHA-256 hash
 * Handles both GET and POST requests
 * @param request - The request object
 * @param bodyText - Optional pre-read body text for POST requests
 * @returns Promise<string> - The cache key (SHA-256 hash)
 */
export async function generateCacheKey(
    request: Request,
    bodyText?: string,
    partition?: string,
    requiredSafetyFeatures: readonly SafetyFeature[] = [],
): Promise<string> {
    const url = new URL(request.url);

    // Filter query parameters, excluding auth params, and sort by key so
    // equivalent URLs reuse the same cache entry regardless of parameter order.
    const filteredParams = new URLSearchParams();
    const queryParams = Array.from(url.searchParams.entries())
        .filter(([key]) => !EXCLUDED_PARAMS.includes(key.toLowerCase()))
        .sort(([keyA], [keyB]) => keyA.localeCompare(keyB));
    for (const [key, value] of queryParams) {
        filteredParams.append(key, value);
    }

    // Normalize HEAD requests to GET for cache key generation
    // since HEAD should return the same headers as GET
    const normalizedMethod = request.method === "HEAD" ? "GET" : request.method;

    const parts = [
        normalizedMethod,
        url.pathname,
        filteredParams.toString(), // Only include non-auth query params
    ];
    const hasQuerySafe = url.searchParams.has("safe");
    let hasBodySafe = false;
    let usesSafety = hasActiveSafety(url.searchParams.get("safe"));
    let streams = parseBooleanLike(url.searchParams.get("stream")) === true;

    // Add filtered body for POST/PUT requests
    if (bodyText && (request.method === "POST" || request.method === "PUT")) {
        try {
            // Try to parse as JSON and filter auth fields
            const bodyObj = JSON.parse(bodyText);
            hasBodySafe = Object.hasOwn(bodyObj, "safe");
            usesSafety ||= hasActiveSafety(bodyObj.safe);
            // JSON requests select response format from the body, not the query.
            streams = parseBooleanLike(bodyObj.stream) === true;
            const filteredBody: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(bodyObj)) {
                if (!EXCLUDED_PARAMS.includes(key.toLowerCase())) {
                    filteredBody[key] = value;
                }
            }
            // Cache is keyed by the user's original input plus safe mode. On a
            // MISS, safety may redact before generation, but keeping the
            // original input in the key prevents unrelated prompts from sharing.
            parts.push(stableStringify(filteredBody));
        } catch {
            // If not JSON, use body as-is
            parts.push(bodyText);
        }
    }
    const safeHeader = request.headers.get(SAFETY_HEADER_NAME);
    if (safeHeader !== null && !hasQuerySafe && !hasBodySafe) {
        parts.push(`${SAFETY_HEADER_NAME}:${safeHeader}`);
        usesSafety ||= hasActiveSafety(safeHeader);
    }
    if (requiredSafetyFeatures.length > 0) {
        parts.push(
            `required-safety:${[...new Set(requiredSafetyFeatures)].sort().join(",")}`,
        );
        usesSafety = true;
    }
    if (usesSafety) {
        parts.push(SAFETY_CACHE_VERSION);
    }
    if (streams) {
        parts.push(STREAM_CACHE_VERSION);
        // Earlier Chat streams could cache an empty length finish as a success.
        if (
            url.pathname === "/v1/chat/completions" ||
            url.pathname === "/text" ||
            url.pathname.startsWith("/text/")
        ) {
            parts.push("empty-length-v1");
        }
    }
    if (url.pathname === "/v1/chat/completions")
        parts.push(CHAT_COMPLETION_CACHE_VERSION);
    if (partition) parts.push(`partition:${partition}`);

    // Generate a hash of all parts using Web Crypto API
    const text = parts.join("|");
    const encoder = new TextEncoder();
    const data = encoder.encode(text);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);

    // Convert hash to hex string
    return Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

/** Headers describing the result can be shared with every joined caller. */
export function isTextResultHeader(name: string): boolean {
    return (
        CACHED_HEADER_NAMES.has(name) ||
        CACHED_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
    );
}

/**
 * Prepare metadata for caching
 * Minimal metadata - only what's needed to serve the cached response
 */
export function prepareMetadata(response: Response): Record<string, string> {
    const metadata: Record<string, string> = {
        response_content_type: response.headers.get("content-type") || "",
        status: response.status.toString(),
        statusText: response.statusText,
        cachedAt: new Date().toISOString(),
    };
    for (const [name, value] of response.headers.entries()) {
        const lowerName = name.toLowerCase();
        if (isTextResultHeader(lowerName)) {
            metadata[`header_${lowerName}`] = value;
        }
    }
    return metadata;
}

type TextCacheEnv = {
    Bindings: CloudflareBindings;
    Variables: {
        requestId: string;
        log: Logger;
    };
};

/**
 * Get a cached response from R2
 */
export async function getCachedResponse<TEnv extends TextCacheEnv>(
    c: Context<TEnv>,
    key: string,
): Promise<Response | null> {
    const cachedObject = await retryTransientR2(
        { retry: "Retrying R2 cache read", failed: "R2 cache read failed" },
        { binding: "TEXT_BUCKET" },
        () => c.env.TEXT_BUCKET.get(key),
    );

    if (!cachedObject) {
        return null;
    }

    const metadata = cachedObject.customMetadata || {};

    // Build headers from metadata
    const headers = new Headers();
    if (metadata.response_content_type) {
        headers.set("content-type", metadata.response_content_type);
    }
    for (const [key, value] of Object.entries(metadata)) {
        if (key.startsWith("header_")) {
            headers.set(key.slice("header_".length), value);
        }
    }

    headers.set("X-Cache", "HIT");
    headers.set("X-Cache-Key", key.substring(0, 16));
    headers.set(
        "X-Cache-Date",
        metadata.cachedAt || cachedObject.uploaded.toISOString(),
    );
    headers.set("Cache-Control", IMMUTABLE_CACHE_CONTROL);

    const responseBody = refreshR2ObjectTtl(
        c.env.TEXT_BUCKET,
        key,
        cachedObject,
        (promise) => c.executionCtx.waitUntil(promise),
        (error) => {
            c.get("log")?.error(
                "[TEXT-CACHE] Error refreshing cached response TTL: {error}",
                { error },
            );
        },
    );

    return new Response(responseBody, {
        status: parseInt(metadata.status || "200", 10),
        statusText: metadata.statusText || "OK",
        headers,
    });
}

// Relay oversized SSE responses without caching them.
const MAX_CACHED_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_STREAM_CHUNKS = 32_768;

/**
 * Create a transform stream that captures chunks for caching
 * Works for both streaming (SSE) and non-streaming (JSON) responses
 * Non-streaming responses just come through as one or a few chunks
 */
export function createCaptureStream<TEnv extends TextCacheEnv>(
    c: Context<TEnv>,
    cacheKey: string,
    response: Response,
): {
    stream: ReadableStream<Uint8Array>;
    write: Promise<void>;
} {
    if (!response.body) {
        throw new Error("Cannot cache a response without a body");
    }
    const log = c.get("log");
    const streaming = response.headers
        .get("content-type")
        ?.includes("text/event-stream");
    let chunks: Uint8Array[] | null = [];
    let totalSize = 0;
    let resolveWrite!: () => void;
    let rejectWrite!: (error: unknown) => void;
    const write = new Promise<void>((resolve, reject) => {
        resolveWrite = resolve;
        rejectWrite = reject;
    });

    const stream = new TransformStream<Uint8Array, Uint8Array>({
        cancel() {
            resolveWrite();
        },
        transform(chunk, controller) {
            totalSize += chunk.byteLength;
            if (
                streaming &&
                chunks &&
                (totalSize > MAX_CACHED_STREAM_BYTES ||
                    chunks.length >= MAX_CACHED_STREAM_CHUNKS)
            ) {
                chunks = null;
            }
            // Save a copy of the chunk for caching later
            chunks?.push(chunk.slice());

            // Pass the chunk through unchanged to the client
            controller.enqueue(chunk);
        },
        flush(_controller) {
            if (!chunks) return resolveWrite();
            // This runs when the stream is complete
            log?.debug(
                "[TEXT-CACHE] Response streaming complete ({chunks} chunks, {size} bytes)",
                {
                    chunks: chunks.length,
                    size: totalSize,
                },
            );

            void (async () => {
                try {
                    const completeResponse = new Uint8Array(totalSize);
                    let offset = 0;
                    for (const chunk of chunks) {
                        completeResponse.set(chunk, offset);
                        offset += chunk.byteLength;
                    }
                    chunks = [];

                    if (
                        streaming &&
                        isStreamingErrorResponse(completeResponse)
                    ) {
                        resolveWrite();
                        return;
                    }

                    await putGenerationResult(
                        c.env.TEXT_BUCKET,
                        cacheKey,
                        completeResponse,
                        {
                            customMetadata: prepareMetadata(response),
                        },
                        "TEXT_BUCKET",
                        c.var.requestId,
                    );
                    log?.info(
                        "[TEXT-CACHE] Streaming response cached successfully ({size} bytes)",
                        { size: totalSize },
                    );
                    resolveWrite();
                } catch (error) {
                    rejectWrite(error);
                }
            })();
        },
    });
    void response.body.pipeTo(stream.writable).catch(rejectWrite);

    return { stream: stream.readable, write };
}
