/** Generation request identity and cache policy; Media owns file storage. */

import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { SAFETY_HEADER_NAME } from "@shared/schemas/safety.ts";
import { IMAGE_DIMENSIONS_HEADER } from "@/schemas/image.ts";
import { generateCacheKey } from "@/utils/media-cache.ts";
import { recordMediaDelivery } from "../media/library-receipts.ts";
import type { AuthVariables } from "./auth.ts";
import {
    callerListCacheScope,
    createGenerationCache,
    createGenerationExecutionCache,
    type GenerationCacheAdapter,
    hashGenerationCacheIdentity,
} from "./generation-cache.ts";
import { getRequiredSafetyFeatures, type ModelVariables } from "./model.ts";
import {
    acceptsStoredImage,
    filterMode,
    TERMS_FILTER_VERSION,
    TERMS_HEADER,
} from "./terms-filter.ts";

type MediaCacheConfig = {
    /** Content types to cache, e.g. ["image/", "video/"] or ["audio/"] */
    mediaTypes: string[];
    /** Label for log messages */
    label: string;
};

// Preserve file/generation metadata, not headers tied to an individual request.
const CACHED_HEADERS = new Set([
    "content-type",
    "content-disposition",
    "content-security-policy",
    "x-content-type-options",
    "song-id",
    "x-elevenlabs-reference-song-id",
    "x-elevenlabs-song-id",
    "x-generation-id",
    IMAGE_DIMENSIONS_HEADER.toLowerCase(),
    "x-fallback-target",
    "x-model-used",
    TERMS_HEADER,
    "x-tts-voice",
    "x-voice-changer-voice",
]);

const MAX_RPC_BYTES = 16 * 1024 * 1024;

function mediaCacheAdapter(config: MediaCacheConfig): GenerationCacheAdapter {
    return {
        storage: "media",
        label: config.label,
        async getKey(c) {
            const variables = c.var as typeof c.var &
                Partial<ModelVariables & AuthVariables>;
            const cacheUrl = new URL(c.var.generationRequestUrl ?? c.req.url);
            // Only the server may supply these cache identity fields.
            for (const field of [
                "__caller_list_key",
                "__request_body",
                "__flux_png",
                "__safe_header",
                "__required_safety",
                "__safety",
                "__model_cache",
            ]) {
                cacheUrl.searchParams.delete(field);
            }
            const listScope = callerListCacheScope(
                variables.auth,
                variables.model,
            );
            if (listScope) {
                c.set("generationCachePrivate", true);
                cacheUrl.searchParams.set("__caller_list_key", listScope);
            }
            if (c.var.generationCacheBody) {
                cacheUrl.searchParams.set(
                    "__request_body",
                    await hashGenerationCacheIdentity(
                        "media",
                        c.var.generationCacheBody,
                    ),
                );
            }
            // Older explicit PNG requests for FLUX stored JPEG bytes under this key.
            if (
                variables.model?.resolved ===
                    "black-forest-labs/flux.1-schnell" &&
                (c.req.method === "POST"
                    ? (
                          c.req.valid("json" as never) as
                              | { output_format?: string }
                              | undefined
                      )?.output_format
                    : cacheUrl.searchParams.get("output_format")) === "png"
            ) {
                cacheUrl.searchParams.append("__flux_png", "1");
            }
            return generateCacheKey(
                cacheUrl,
                c.req.header(SAFETY_HEADER_NAME),
                getRequiredSafetyFeatures(variables.model),
                [
                    variables.model?.definition.cacheVersion,
                    // An image stored before the Terms filter refused
                    // anything was never checked: do not serve it under it.
                    variables.model?.definition.category === "image" &&
                    filterMode(c) === "block"
                        ? `terms-${TERMS_FILTER_VERSION}`
                        : undefined,
                ]
                    .filter(Boolean)
                    .join(":") || undefined,
            );
        },
        async get(c, cacheKey) {
            const response = await c.env.MEDIA.get(cacheKey);
            if (!response) return null;
            if (!acceptsStoredImage(c, response)) {
                await response.body?.cancel();
                return null;
            }
            if (!c.var.generationExecution) {
                recordMediaDelivery(c, cacheKey, response);
            }
            response.headers.set(
                "Cache-Control",
                c.var.generationCachePrivate
                    ? "private, no-store"
                    : IMMUTABLE_CACHE_CONTROL,
            );
            response.headers.set("X-Cache", "HIT");
            return response;
        },
        shouldCache(response) {
            const contentType = response.headers.get("content-type");
            return (
                response.ok &&
                config.mediaTypes.some((type) => contentType?.includes(type))
            );
        },
        capture(c, cacheKey, response) {
            const captured = c.var.generationExecution
                ? new Response(null, response)
                : response.clone();
            captured.headers.set("X-Cache", "MISS");
            if (c.var.generationCachePrivate) {
                captured.headers.set("Cache-Control", "private, no-store");
            }
            const headers = new Headers(response.headers);
            for (const name of [...headers.keys()]) {
                if (
                    !CACHED_HEADERS.has(name) &&
                    !name.startsWith("x-safety-") &&
                    !name.startsWith("x-usage-")
                ) {
                    headers.delete(name);
                }
            }
            // Bytes cross RPC as one value: Media reading a streamed body in
            // JavaScript sometimes got the call killed as hung. RPC caps a call
            // at 32 MiB, so larger outputs still go as a known-length stream.
            const bytes = c.var.generationMediaBytes;
            const stream =
                bytes && bytes.byteLength > MAX_RPC_BYTES
                    ? {
                          body: new Response(bytes)
                              .body as ReadableStream<Uint8Array>,
                          length: bytes.byteLength,
                      }
                    : c.var.generationMediaStream;
            const write =
                bytes && bytes.byteLength <= MAX_RPC_BYTES
                    ? c.env.MEDIA.putBytes(
                          cacheKey,
                          bytes,
                          headers,
                          c.var.requestId,
                      )
                    : stream?.length !== undefined
                      ? c.env.MEDIA.putStream(
                            cacheKey,
                            stream.body,
                            stream.length,
                            headers,
                        )
                      : c.env.MEDIA.put(
                            cacheKey,
                            new Response(stream?.body ?? response.body, {
                                headers,
                            }),
                            c.var.requestId,
                        );
            return { response: captured, write };
        },
    };
}

const imageAdapter = mediaCacheAdapter({
    mediaTypes: ["image/", "video/"],
    label: "image-cache",
});
export const imageCache = createGenerationCache(imageAdapter);
export const imageExecutionCache = createGenerationExecutionCache(imageAdapter);

const audioAdapter = mediaCacheAdapter({
    mediaTypes: ["audio/", "application/zip"],
    label: "audio-cache",
});
export const audioCache = createGenerationCache(audioAdapter);
export const audioExecutionCache = createGenerationExecutionCache(audioAdapter);

const model3dAdapter = mediaCacheAdapter({
    mediaTypes: ["model/"],
    label: "3d-cache",
});
export const model3dCache = createGenerationCache(model3dAdapter);
export const model3dExecutionCache =
    createGenerationExecutionCache(model3dAdapter);
