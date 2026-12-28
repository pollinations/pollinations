import { bytesToHex } from "@shared/client-ip.ts";
import { errorCategory, UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import stableStringify from "fast-json-stable-stringify";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { RequestIdVariables } from "hono/request-id";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { StoredInput } from "@/middleware/multipart-inputs.ts";
import type {
    ProviderJob,
    UpdateProviderJob,
} from "./generation-deduplication.ts";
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

/** Error names logged as is; any other name is author-controlled text. */
const KNOWN_ERROR_NAMES = new Set([
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "AbortError",
    "TimeoutError",
    "HTTPException",
    "UpstreamError",
]);

/**
 * Why a cache read failed, as fixed categories: the error's own text can hold
 * keys or provider output, so it is never logged. R2 read errors are named by
 * operation and code here only; errorCategory keeps the labels Infra Watch
 * matches.
 */
export function cacheFailureFields(error: unknown): {
    cause: string;
    errorName: string;
} {
    if (!(error instanceof Error)) {
        return { cause: "non_error", errorName: "non_error" };
    }
    const r2Read = /^(get|head): .+\((\d{5})\)$/.exec(error.message);
    return {
        cause: r2Read
            ? `${r2Read[1]}: R2 error (${r2Read[2]})`
            : errorCategory(error),
        errorName: KNOWN_ERROR_NAMES.has(error.name) ? error.name : "other",
    };
}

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
    /** Detached media can hand the cache its only copy of a large provider stream. */
    generationMediaStream?: {
        body: ReadableStream<Uint8Array>;
        length?: number;
        /** Set when the provider charged for the job and it can be downloaded again. */
        reopen?: () => Promise<{
            stream: ReadableStream<Uint8Array>;
            length?: number;
        }>;
        billedUsage?: Usage;
    };
    /** Detached media already in memory, which Media receives as bytes. */
    generationMediaBytes?: Uint8Array<ArrayBuffer>;
    generationCache?: {
        adapter: GenerationCacheAdapter;
        key: string;
    };
    /** Native route replayed when a public endpoint only formats its result. */
    generationRequestUrl?: URL;
    generationRequestMethod?: string;
    /** POST body passed to the generation executor: text, or the parsed form. */
    generationRequestBody?: string | FormData;
    /** Uploaded files Media stored for this request, by URL. */
    storedInputs?: Map<string, StoredInput>;
    /** Media's refusal of the inputs, raised once the request is tracked. */
    inputError?: { status: 400 | 413 | 429; message: string };
    /** Content type for a normalized body. */
    generationRequestContentType?: string;
    /** Canonical body identity used by body-aware cache adapters. */
    generationCacheBody?: string;
    /** The detached executor writes to the identity chosen by its caller. */
    generationExecution?: {
        admittedAt?: number;
        providerJob?: ProviderJob;
        updateProviderJob?: UpdateProviderJob;
        /** Releases a job kept until its output is stored. */
        settleProviderJob?: () => Promise<void>;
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

async function formDataIdentity(formData: FormData): Promise<string> {
    const identity = new Map<string, unknown[]>();

    for (const [name, value] of formData.entries()) {
        if (name.toLowerCase() === "key") continue;
        const values = identity.get(name) ?? [];
        if (value instanceof File) {
            // The DOM lib's Crypto type hides Workers' DigestStream.
            const digest = new (
                crypto as unknown as { DigestStream: typeof DigestStream }
            ).DigestStream("SHA-256");
            await value.stream().pipeTo(digest);
            values.push({
                file: value.name,
                type: value.type,
                hash: bytesToHex(await digest.digest),
            });
        } else {
            values.push(value);
        }
        identity.set(name, values);
    }

    return stableStringify(Object.fromEntries(identity));
}

/** Sets the replayable body and cache identity of a POST generation route. */
export const prepareGenerationRequest = createMiddleware<GenerationCacheEnv>(
    async (c, next) => {
        const contentType = c.req.header("content-type") ?? "";
        // Hono caches the form model.ts already parsed.
        if (contentType.toLowerCase().includes("multipart/form-data")) {
            let formData: FormData;
            try {
                formData = await c.req.formData();
            } catch {
                throw new HTTPException(400, {
                    message: "Invalid multipart form data",
                });
            }
            c.set("generationRequestBody", formData);
            c.set("generationCacheBody", await formDataIdentity(formData));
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

/**
 * Waits before each extra cache read. A brief storage error must not fail a
 * request with 503, nor cost a caller a run that already finished and billed.
 */
export const CACHE_READ_RETRY_DELAYS_MS = [200, 600];

/** Reads a cache entry, retrying failed reads. It only reads, never generates. */
export async function readCache(
    c: Context<GenerationCacheEnv>,
    adapter: GenerationCacheAdapter,
    key: string,
    stage: string,
    retryDelaysMs = CACHE_READ_RETRY_DELAYS_MS,
): Promise<Response | null> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await adapter.get(c, key);
        } catch (error) {
            const retryIn = retryDelaysMs[attempt];
            c.get("log")
                .getChild(adapter.label)
                .error("Error reading cached response {cause}", {
                    stage,
                    attempt: attempt + 1,
                    willRetry: retryIn !== undefined,
                    ...cacheFailureFields(error),
                });
            if (retryIn === undefined) throw error;
            await new Promise((resolve) => setTimeout(resolve, retryIn));
        }
    }
}

async function lookup(
    c: Context<GenerationCacheEnv>,
    adapter: GenerationCacheAdapter,
    cacheKey: string,
    stage: string,
    retryDelaysMs?: number[],
): Promise<Response | null> {
    const log = c.get("log").getChild(adapter.label);
    const cached = await readCache(c, adapter, cacheKey, stage, retryDelaysMs);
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
            // A streamed request generates uncached when the read fails, so
            // only a request that would get a 503 waits for retries.
            const cached = await lookup(
                c,
                adapter,
                cacheKey,
                "lookup",
                coordinate ? undefined : [],
            );
            if (cached) return cached;
        } catch (error) {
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

const STORE_ATTEMPTS = 3;

/**
 * Media is only successful once stored: settle before the outer tracking
 * middleware bills it, so nobody pays for a lost output. The exception is a
 * job the provider charged for and can deliver again: a broken transfer is
 * downloaded again, and the charge stands if every attempt fails.
 */
async function storeMedia(
    c: Context<GenerationCacheEnv>,
    adapter: GenerationCacheAdapter,
    cacheKey: string,
    write: Promise<void>,
): Promise<void> {
    const media = c.var.generationMediaStream;
    const reopen = media?.reopen;
    if (!reopen) return write;
    const settle = c.var.generationExecution?.settleProviderJob;
    for (let attempt = 1; ; attempt++) {
        try {
            if (attempt === 1) await write;
            else {
                const { stream, length } = await reopen();
                c.set("generationMediaStream", { body: stream, length });
                await adapter.capture(c, cacheKey, c.res).write;
            }
            break;
        } catch (error) {
            c.get("log")
                .getChild(adapter.label)
                .error("Error storing generated media {cause}", {
                    attempt,
                    ...cacheFailureFields(error),
                });
            if (attempt < STORE_ATTEMPTS) continue;
            await settle?.();
            throw UpstreamError.fromProvider(502, {
                message:
                    "The generated video could not be saved. The video was generated, so this request was charged.",
                billedUsage: media.billedUsage,
                cause: error,
            });
        }
    }
    await settle?.();
}

/** Cache lifecycle used only by the detached generation executor. */
export function createGenerationExecutionCache(
    adapter: GenerationCacheAdapter,
) {
    return createMiddleware<GenerationCacheEnv>(async (c, next) => {
        const execution = c.var.generationExecution;
        if (!execution)
            throw new Error("Generation execution context is missing");
        const cacheKey = execution.cacheKey;

        try {
            // A resumed provider job still has to be settled and billed, even
            // if the interrupted run already stored its file.
            const cached =
                !execution.providerJob &&
                (await lookup(c, adapter, cacheKey, "execution_lookup"));
            if (cached) return cached;
        } catch (error) {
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

        if (adapter.storage === "media") {
            await storeMedia(c, adapter, cacheKey, cacheWrite);
            execution.registerCacheWrite(Promise.resolve());
            return;
        }
        // Text stores what the caller reads, so it cannot wait here.
        execution.registerCacheWrite(cacheWrite);
    });
}
