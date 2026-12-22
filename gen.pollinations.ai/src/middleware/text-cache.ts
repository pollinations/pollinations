/**
 * Text cache middleware for gen.pollinations.ai
 * Implements cache lookup before access checks.
 * Adapted from gen.pollinations.ai/cloudflare-cache
 */

import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import {
    createCaptureStream,
    generateCacheKey,
    getCachedResponse,
} from "@/utils/text-cache.ts";
import type { AuthVariables } from "./auth.ts";
import {
    callerListCacheScope,
    createGenerationCache,
    createGenerationExecutionCache,
    type GenerationCacheAdapter,
} from "./generation-cache.ts";
import { getRequiredSafetyFeatures, type ModelVariables } from "./model.ts";

/**
 * Text cache middleware
 * - Checks cache before auth/balance checks so cache hits can remain public
 * - Returns immediately on cache HIT
 * - On MISS: continues to auth/rate limiting/origin
 * - After origin response: caches it (handles both streaming and non-streaming)
 *
 * Note: Only apply this middleware to cacheable routes (e.g., /v1/chat/completions, /text/:prompt)
 * Non-cacheable routes like /v1/models should NOT use this middleware
 */
const textCacheAdapter: GenerationCacheAdapter = {
    storage: "text",
    label: "text-cache",
    async getKey(c) {
        // Hono caches body text across c.req.json()/text(), so this still works
        // after upstream validators have parsed JSON.
        let bodyText: string | undefined;
        if (c.req.method === "POST" || c.req.method === "PUT") {
            bodyText = c.var.generationCacheBody ?? (await c.req.text());
        }

        const variables = c.var as typeof c.var &
            Partial<AuthVariables & ModelVariables>;
        // seed -1 asks for a fresh generation, so each request gets its own entry.
        const seed =
            c.req.method === "GET" || c.req.method === "HEAD"
                ? Number(c.req.query("seed"))
                : (
                      c.req.valid("json" as never) as
                          | { seed?: number }
                          | undefined
                  )?.seed;
        const listScope = callerListCacheScope(variables.auth, variables.model);
        if (listScope || seed === -1) {
            c.set("generationCachePrivate", true);
        }
        // Agent runs are unique; caller lists are stable per key because their
        // choices depend on that key's permissions and available budget.
        const cacheScope = variables.model?.cacheScope;
        const partition = cacheScope
            ? `${cacheScope}:key:${variables.auth?.apiKey?.id ?? "anonymous"}:run:${c.var.requestId}`
            : seed === -1
              ? `random-seed:${crypto.randomUUID()}`
              : listScope
                ? `caller-list:${listScope}`
                : undefined;
        const cacheVersions = [
            variables.model?.definition.cacheVersion,
            ...(variables.model?.fallbackEntries?.map(
                ({ definition }) => definition.cacheVersion,
            ) ?? []),
        ].filter((version): version is string => version !== undefined);
        return generateCacheKey(
            c.req.raw,
            bodyText,
            cacheVersions.length
                ? JSON.stringify([partition, ...new Set(cacheVersions)])
                : partition,
            getRequiredSafetyFeatures(variables.model),
        );
    },
    async get(c, cacheKey) {
        const response = await getCachedResponse(c, cacheKey);
        if (response && c.var.generationCachePrivate) {
            response.headers.set("Cache-Control", "private, no-store");
        }
        return response;
    },
    shouldCache(response) {
        return response.status === 200 && response.body !== null;
    },
    capture(c, cacheKey, response) {
        const capture = createCaptureStream(c, cacheKey, response);
        const captured = new Response(capture.stream, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
        captured.headers.set("X-Cache", "MISS");
        captured.headers.set("X-Cache-Key", cacheKey.substring(0, 16));
        captured.headers.set(
            "Cache-Control",
            c.var.generationCachePrivate
                ? "private, no-store"
                : IMMUTABLE_CACHE_CONTROL,
        );
        return { response: captured, write: capture.write };
    },
};

export const textCache = createGenerationCache(textCacheAdapter);
export const textExecutionCache =
    createGenerationExecutionCache(textCacheAdapter);

// Routes whose request body does not describe the fetched resource must never
// serve a stored response: an OCR body carries a document_url, so the same key
// would replay a document that has since changed — or one caller's signed URL.
// The cache still carries the detached execution's result back to its caller,
// so only the key is request-scoped: written once, read back by that request,
// never matched again.
export const perRequestTextCache = createGenerationCache({
    ...textCacheAdapter,
    getKey: async (c) => {
        c.set("generationCachePrivate", true);
        return `${await textCacheAdapter.getKey(c)}:${c.get("requestId")}`;
    },
});
