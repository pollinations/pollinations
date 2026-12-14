import { bytesToHex } from "@shared/client-ip.ts";
import { UpstreamError } from "@shared/error.ts";
import stableStringify from "fast-json-stable-stringify";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { RequestIdVariables } from "hono/request-id";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { StoredInput } from "@/middleware/multipart-inputs.ts";
import type { ModelVariables } from "./model.ts";

/** Caller-specific attempts must not share another payer's refusal or result. */
export function callerCacheScope(
    auth: AuthVariables["auth"] | undefined,
): string {
    if (auth?.apiKey?.id) return `key:${auth.apiKey.id}`;
    if (auth?.user?.id) return `user:${auth.user.id}`;
    return "anonymous";
}

/**
 * Caller lists and publisher fallbacks depend on current permissions. The
 * cached answer must belong to that permitted list, not just to the key.
 */
export function callerListCacheScope(
    auth: AuthVariables["auth"] | undefined,
    model: ModelVariables["model"] | undefined,
): string | undefined {
    if (!model) return undefined;
    const callerList = model.requested?.includes(",");
    if (!callerList && !model.filteredFallbacks) return undefined;
    const permitted = [
        model.resolved,
        ...(model.fallbackEntries ?? []).map(({ id }) => id),
    ];
    // Explicit lists depend on caller budget. A filtered publisher chain
    // can still share results across keys with the same permitted models.
    const scope = callerList ? callerCacheScope(auth) : "publisher";
    return `${scope}:models:${permitted.join(",")}`;
}

export type GenerationCacheStorage = "media" | "text";

/** Opaque identity shared by coordination and low-volume cache telemetry. */
export async function hashGenerationCacheIdentity(
    storage: GenerationCacheStorage,
    key: string,
): Promise<string> {
    const bytes = new TextEncoder().encode(`${storage}:${key}`);
    return bytesToHex(await crypto.subtle.digest("SHA-256", bytes));
}

export type GenerationCacheVariables = {
    /** Caller-scoped entries stay internal; shared HTTP caches must not replay them. */
    generationCachePrivate?: boolean;
    generationCacheSkipWrite?: boolean;
    /** Detached media can hand the cache its only copy of a large provider stream. */
    generationMediaStream?: {
        body: ReadableStream<Uint8Array>;
        length?: number;
    };
    generationCache?: {
        adapter: GenerationCacheAdapter;
        key: string;
    };
    /** Native route replayed when a public endpoint only formats its result. */
    generationRequestUrl?: URL;
    generationRequestMethod?: string;
    /** Normalized POST body passed to the generation executor. */
    generationRequestBody?: string | Uint8Array;
    /** Multipart body parsed during model resolution and reused downstream. */
    formData?: FormData;
    /** Uploaded files Media stored for this request, by URL. */
    storedInputs?: Map<string, StoredInput>;
    /** Media's refusal of the inputs, raised once the request is tracked. */
    inputError?: { status: 400 | 413 | 429; message: string };
    /** Content type for a normalized multipart body. */
    generationRequestContentType?: string;
    /** Canonical body identity used by body-aware cache adapters. */
    generationCacheBody?: string;
    /** The detached executor writes to the identity chosen by its caller. */
    generationExecution?: {
        cacheKey: string;
        originalPath?: string;
        originalModel?: string;
        registerCacheWrite: (promise: Promise<void>) => void;
    };
};

export type GenerationCacheEnv = {
    Bindings: CloudflareBindings;
    Variables: LoggerVariables &
        RequestIdVariables &
        GenerationCacheVariables &
        Partial<AuthVariables>;
};

export type GenerationCacheAdapter = {
    storage: GenerationCacheStorage;
    label: string;
    getKey: (c: Context<GenerationCacheEnv>) => Promise<string> | string;
    get: (
        c: Context<GenerationCacheEnv>,
        key: string,
    ) => Promise<Response | null>;
    shouldCache: (response: Response) => boolean;
    capture: (
        c: Context<GenerationCacheEnv>,
        key: string,
        response: Response,
    ) => { response: Response; write: Promise<void> };
};

/** One stable identity per JSON body: key order and the `key` credential do not matter. */
export function normalizedJsonBody(body: string): string {
    try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const key of Object.keys(parsed)) {
                if (key.toLowerCase() === "key") delete parsed[key];
            }
        }
        return stableStringify(parsed);
    } catch {
        return body;
    }
}

async function normalizedFormData(formData: FormData): Promise<{
    body: Uint8Array;
    contentType: string;
    identity: string;
}> {
    const identity = new Map<string, unknown[]>();

    for (const [name, value] of formData.entries()) {
        if (name.toLowerCase() === "key") continue;
        const values = identity.get(name) ?? [];
        if (value instanceof File) {
            const bytes = new Uint8Array(await value.arrayBuffer());
            values.push({
                file: value.name,
                type: value.type,
                hash: bytesToHex(await crypto.subtle.digest("SHA-256", bytes)),
            });
        } else {
            values.push(value);
        }
        identity.set(name, values);
    }

    const encoded = new Response(formData);
    return {
        body: new Uint8Array(await encoded.arrayBuffer()),
        contentType: encoded.headers.get("content-type") ?? "",
        identity: stableStringify(Object.fromEntries(identity)),
    };
}

/** Captures one replayable body and one stable identity for every POST route. */
export const prepareGenerationRequest = createMiddleware<GenerationCacheEnv>(
    async (c, next) => {
        if (c.req.method === "GET" || c.req.method === "HEAD") {
            return next();
        }

        if (c.var.generationRequestBody !== undefined) {
            // A route that already declared its cache identity keeps it: the
            // replayable body carries fields, such as the response format,
            // that do not change the generated file. Deriving one it would
            // discard copies a body that may hold megabytes of inline images.
            if (c.var.generationCacheBody !== undefined) return next();
            const body = c.var.generationRequestBody;
            c.set(
                "generationCacheBody",
                typeof body === "string"
                    ? normalizedJsonBody(body)
                    : bytesToHex(
                          await crypto.subtle.digest(
                              "SHA-256",
                              body.slice().buffer,
                          ),
                      ),
            );
            return next();
        }

        const contentType = c.req.header("content-type") ?? "";
        if (
            c.var.formData ||
            contentType.toLowerCase().includes("multipart/form-data")
        ) {
            let formData = c.var.formData;
            if (!formData) {
                try {
                    formData = await c.req.formData();
                } catch {
                    throw new HTTPException(400, {
                        message: "Invalid multipart form data",
                    });
                }
            }
            const normalized = await normalizedFormData(formData);
            c.set("generationRequestBody", normalized.body);
            c.set("generationRequestContentType", normalized.contentType);
            c.set("generationCacheBody", normalized.identity);
            return next();
        }

        const body = await c.req.text();
        c.set("generationRequestBody", body);
        c.set("generationCacheBody", normalizedJsonBody(body));
        return next();
    },
);

function replaceCapturedResponse(
    c: Context<GenerationCacheEnv>,
    captured: Response,
): void {
    if (captured === c.res) return;
    // Hono's response setter gives the previous response headers precedence.
    // Copy adapter-owned headers first so they survive the body replacement.
    for (const [name, value] of captured.headers) {
        c.res.headers.set(name, value);
    }
    c.res = captured;
}

async function lookup(
    c: Context<GenerationCacheEnv>,
    adapter: GenerationCacheAdapter,
    cacheKey: string,
): Promise<Response | null> {
    const log = c.get("log").getChild(adapter.label);
    const cached = await adapter.get(c, cacheKey);
    if (cached) {
        log.info("Cache HIT");
    } else {
        log.debug("Cache MISS");
        c.header("X-Cache", "MISS");
    }
    return cached;
}

function capture(
    c: Context<GenerationCacheEnv>,
    adapter: GenerationCacheAdapter,
    cacheKey: string,
): Promise<void> | undefined {
    if (
        !c.res ||
        c.res.headers.get("X-Cache") === "HIT" ||
        !adapter.shouldCache(c.res)
    ) {
        return;
    }

    if (c.var.generationCacheSkipWrite) {
        c.res.headers.set("Cache-Control", "private, no-store");
        return;
    }
    c.get("log").getChild(adapter.label).debug("Caching response");
    const captured = adapter.capture(c, cacheKey, c.res);
    replaceCapturedResponse(c, captured.response);
    return captured.write;
}

/** Shared cache lifecycle; storage and serialization stay adapter-owned. */
export function createGenerationCache(adapter: GenerationCacheAdapter) {
    return createMiddleware<GenerationCacheEnv>(async (c, next) => {
        // A cached result is still that model's output: check the key may use it.
        c.var.auth?.requireModelAccess();
        const log = c.get("log").getChild(adapter.label);
        const cacheKey = await adapter.getKey(c);
        const track = (
            c.var as GenerationCacheEnv["Variables"] & {
                track?: {
                    streamRequested?: boolean;
                    detachedExecutionTracked?: boolean;
                };
            }
        ).track;
        const coordinate = track?.streamRequested !== true;

        try {
            const cached = await lookup(c, adapter, cacheKey);
            if (cached) return cached;
        } catch (error) {
            log.error("Error retrieving cached response");
            if (coordinate) {
                throw new HTTPException(503, {
                    message: "Generation cache is temporarily unavailable",
                    cause: error,
                });
            }
        }

        if (coordinate) {
            c.set("generationCache", { adapter, key: cacheKey });
        }

        await next();
        // The detached executor already handled this request and saved
        // anything cacheable; never save its response a second time.
        if (track?.detachedExecutionTracked) return;

        const cacheWrite = capture(c, adapter, cacheKey);
        if (cacheWrite) {
            c.executionCtx.waitUntil(
                cacheWrite.catch(() => {
                    log.error("Error caching response");
                }),
            );
        }
    });
}

/** Cache lifecycle used only by the detached generation executor. */
export function createGenerationExecutionCache(
    adapter: GenerationCacheAdapter,
) {
    return createMiddleware<GenerationCacheEnv>(async (c, next) => {
        const log = c.get("log").getChild(adapter.label);
        const execution = c.var.generationExecution;
        if (!execution)
            throw new Error("Generation execution context is missing");
        const cacheKey = execution.cacheKey;

        try {
            const cached = await lookup(c, adapter, cacheKey);
            if (cached) return cached;
        } catch (error) {
            log.error("Error retrieving cached response");
            throw new HTTPException(503, {
                message: "Generation cache is temporarily unavailable",
                cause: error,
            });
        }

        c.set("generationCache", { adapter, key: cacheKey });
        await next();

        const cacheWrite = capture(c, adapter, cacheKey);
        if (!cacheWrite) {
            // Media reaches the caller only through storage.
            if (
                adapter.storage !== "media" ||
                !c.res.ok ||
                c.res.headers.get("X-Cache") === "HIT"
            )
                return;
            await (c.var.generationMediaStream?.body ?? c.res.body)
                ?.cancel()
                .catch(() => undefined);
            throw UpstreamError.fromProvider(502, {
                message: `Provider returned an output that cannot be stored (${c.res.headers.get("content-type")})`,
            });
        }

        // Media is only successful once stored: settle before the outer
        // tracking middleware bills it, so nobody pays for a lost output. Text
        // stores what the caller reads, so it cannot wait here.
        if (adapter.storage === "media") await cacheWrite;
        execution.registerCacheWrite(cacheWrite);
    });
}
