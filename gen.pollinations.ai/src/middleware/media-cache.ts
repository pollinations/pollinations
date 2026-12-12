/** Generation request identity and cache policy; Media owns file storage. */

import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { BASELINE_SAFETY_CACHE_VERSION } from "@shared/schemas/baseline-safety.ts";
import { SAFETY_HEADER_NAME } from "@shared/schemas/safety.ts";
import { IMAGE_DIMENSIONS_HEADER } from "@/schemas/image.ts";
import {
    resolveBaselineModerationConfig,
    shouldRunBaselineModerationForModel,
} from "@/utils/baseline-moderation.ts";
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
    "x-tts-voice",
    "x-voice-changer-voice",
]);

function mediaCacheAdapter(config: MediaCacheConfig): GenerationCacheAdapter {
    return {
        storage: "media",
        label: config.label,
        async getKey(c) {
            const variables = c.var as typeof c.var &
                Partial<ModelVariables & AuthVariables>;
            const cacheUrl = new URL(c.var.generationRequestUrl ?? c.req.url);
            if (variables.model?.requested.includes(",")) {
                c.set("generationCachePrivate", true);
                cacheUrl.searchParams.set(
                    "__caller_list_key",
                    callerListCacheScope(variables.auth, variables.model),
                );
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
            const baselineConfig = resolveBaselineModerationConfig(c.env);
            const baselineSafetyVersion =
                config.mediaTypes.includes("image/") &&
                baselineConfig?.mode === "enforce" &&
                shouldRunBaselineModerationForModel(
                    baselineConfig,
                    variables.model,
                )
                    ? BASELINE_SAFETY_CACHE_VERSION
                    : undefined;
            return generateCacheKey(
                cacheUrl,
                c.req.header(SAFETY_HEADER_NAME),
                getRequiredSafetyFeatures(variables.model),
                variables.model?.definition.cacheVersion,
                baselineSafetyVersion,
            );
        },
        async get(c, cacheKey) {
            const response = await c.env.MEDIA.get(cacheKey);
            if (!response) return null;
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
                response.headers.get("x-cache") !== "HIT" &&
                config.mediaTypes.some((type) => contentType?.includes(type))
            );
        },
        capture(c, cacheKey, response) {
            const captured = new Response(response.body, response);
            captured.headers.set("X-Cache", "MISS");
            if (c.var.generationCachePrivate) {
                captured.headers.set("Cache-Control", "private, no-store");
            }
            const stored = new Response(captured.clone().body, captured);
            for (const name of [...stored.headers.keys()]) {
                if (
                    !CACHED_HEADERS.has(name) &&
                    !name.startsWith("x-safety-") &&
                    !name.startsWith("x-usage-")
                ) {
                    stored.headers.delete(name);
                }
            }
            const stream = c.var.generationMediaStream;
            return {
                response: captured,
                write: stream
                    ? c.env.MEDIA.putStream(
                          cacheKey,
                          stream.body,
                          stream.length,
                          stored.headers,
                      )
                    : c.env.MEDIA.put(cacheKey, stored, c.var.requestId),
            };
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
