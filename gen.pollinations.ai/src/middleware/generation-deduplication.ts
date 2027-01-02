import type { BalanceCheckResult } from "@shared/billing/balance.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { getRoutePath } from "@shared/util.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type {
    AuthVariables,
    GenerationAuthSnapshot,
} from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import type {
    GenerationCacheAdapter,
    GenerationCacheEnv,
    GenerationCacheStorage,
} from "@/middleware/generation-cache.ts";
import {
    hashGenerationCacheIdentity,
    readCache,
} from "@/middleware/generation-cache.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import type { WalletHold } from "@/utils/wallet-hold.ts";
import { streamForm } from "../utils/stream-form.ts";

export type GenerationErrorSnapshot = {
    httpStatus: number;
    headers: [string, string][];
    body: Uint8Array;
    /** A balance refusal's chat wording; the body holds the API wording, with the key's amounts. */
    chatMessage?: string;
    /** Keep the key-specific fix link out of persisted job status. */
    skippedPaidFallback?: boolean;
};

export type GenerationCacheIdentity = {
    storage: GenerationCacheStorage;
    key: string;
};

export type GenerationRequestSnapshot = {
    url: string;
    method: string;
    /** Public route when execution uses an adapted native request. */
    originalPath?: string;
    originalModel?: string;
    headers: [string, string][];
};

// Includes queue time. A completed dub can settle after this, without polling.
export const PROVIDER_JOB_TIMEOUT_MS = 60 * 60_000;

/** Resume the admitted attempt, including its original wallet reservation. */
export type ProviderJob = {
    id: string;
    model: string;
    hold?: WalletHold;
    /** Both lengths when a dub must pause new purchases. */
    overrun?: string;
    /** Completed audio we paid for but could not yet deliver. */
    dubSeconds?: number;
};

export type UpdateProviderJob = (
    expectedId: string | undefined,
    job: ProviderJob | undefined,
) => Promise<boolean>;

/**
 * Job metadata sent to the coordinator. The body travels separately as a
 * stream because serialized RPC values are capped at 32 MiB.
 */
export type GenerationJob = {
    admittedAt?: number;
    providerJob?: ProviderJob;
    cache: GenerationCacheIdentity;
    request: GenerationRequestSnapshot;
    auth: GenerationAuthSnapshot;
    requestId: string;
    balanceCheckResult: BalanceCheckResult;
    /** Server-measured attachment sizes for replaying compact Responses requests. */
    storedInputs?: GenerationCacheEnv["Variables"]["storedInputs"];
    mediaMeasurements?: GenerationCacheEnv["Variables"]["mediaMeasurements"];
    safetyScanSettled?: boolean;
};

export type GenerationOutcome =
    | { status: "uncached"; body: string; headers: [string, string][] }
    | { status: "cached" }
    | { status: "generated" }
    | {
          status: "failed";
          error: GenerationErrorSnapshot;
      };

export type AsyncJobRecord = {
    /** All accounts that actually submitted this identical request. */
    ownerIds: string[];
    cache: GenerationCacheIdentity;
    status: "pending" | "succeeded" | "failed";
    createdAt: number;
    completedAt?: number;
    error?: { httpStatus: number; message: string };
};

type DeduplicationEnv = {
    Bindings: CloudflareBindings;
    Variables: GenerationCacheEnv["Variables"] &
        AuthVariables & {
            balance: BalanceVariables["balance"];
            safetyScanSettled?: boolean;
            track?: {
                streamRequested?: boolean;
                detachedExecutionTracked?: boolean;
            };
        } & Partial<ModelVariables>;
};

function createAuthSnapshot(
    auth: AuthVariables["auth"],
): GenerationAuthSnapshot {
    const user = auth.requireUser();
    let apiKey: GenerationAuthSnapshot["apiKey"];
    if (auth.apiKey) {
        const { rawKey: _rawKey, ...persistedApiKey } = auth.apiKey;
        apiKey = persistedApiKey;
    }
    return {
        user: { id: user.id, tier: user.tier },
        ...(apiKey && { apiKey }),
        ...(auth.agentRun && { agentRun: auth.agentRun }),
    };
}

async function createJob(
    c: Context<DeduplicationEnv>,
    adapter: GenerationCacheAdapter,
    key: string,
): Promise<{ job: GenerationJob; body?: ReadableStream<Uint8Array> }> {
    const balanceCheckResult = c.var.balance.balanceCheckResult;
    if (!balanceCheckResult) {
        throw new Error("Generation balance snapshot is missing");
    }

    const method = c.var.generationRequestMethod ?? c.req.method;
    // Hono dispatches HEAD as GET and the cache key normalizes HEAD to GET, so
    // replay it as GET: the executor must read the response body so the capture
    // stream stores it. The outer HEAD response still drops the body.
    const replayMethod = method === "HEAD" ? "GET" : method;
    // Media routes hand over the body text, a normalized image body or the
    // parsed form; chat replays the body bytes Hono cached. Encoded once per
    // run, so a form gets a boundary matching its header.
    const body =
        replayMethod === "GET"
            ? undefined
            : (c.var.generationRequestBody ?? (await c.req.arrayBuffer()));
    const upload = body instanceof FormData ? streamForm(body) : undefined;
    const replay = upload ?? new Response(body);

    // Detached jobs are persisted by the coordinator. They replay with the
    // authenticated identity snapshot below, so retaining request credentials
    // in the URL or headers is unnecessary and would extend their exposure.
    const headers = new Headers(c.req.raw.headers);
    for (const name of [
        "authorization",
        "proxy-authorization",
        "cookie",
        "cookie2",
        "x-api-key",
    ]) {
        headers.delete(name);
    }
    const contentType =
        upload?.contentType ?? c.var.generationRequestContentType;
    if (contentType) headers.set("content-type", contentType);

    const replayUrl = new URL(c.var.generationRequestUrl?.href ?? c.req.url);
    // Query-string credentials are accepted by extractApiKey too. The
    // executor authenticates from authSnapshot, not from this parameter.
    replayUrl.searchParams.delete("key");

    const job: GenerationJob = {
        cache: { storage: adapter.storage, key },
        request: {
            url: replayUrl.href,
            method: replayMethod,
            ...(c.var.generationRequestUrl && {
                originalPath: getRoutePath(c),
                originalModel: c.var.model?.requested,
            }),
            headers: [...headers.entries()],
        },
        auth: createAuthSnapshot(c.var.auth),
        ...(adapter.storage === "text" &&
            c.var.storedInputs && { storedInputs: c.var.storedInputs }),
        mediaMeasurements: c.var.mediaMeasurements,
        safetyScanSettled: c.var.safetyScanSettled,
        requestId: c.get("requestId"),
        balanceCheckResult,
    };
    return { job, body: replay.body ?? undefined };
}

function refusalDetails(error: GenerationErrorSnapshot) {
    try {
        const envelope: {
            error?: { message?: unknown; code?: unknown; fixUrl?: unknown };
        } = JSON.parse(new TextDecoder().decode(error.body));
        return envelope?.error;
    } catch {
        return undefined;
    }
}

/** Rebuild a balance refusal so the route can present its text notice. */
function paymentRefusal(
    error: GenerationErrorSnapshot,
): PaymentRequiredError | undefined {
    if (error.httpStatus !== 402) return undefined;
    const body = refusalDetails(error);
    if (
        typeof body?.message !== "string" ||
        typeof body.code !== "string" ||
        typeof body.fixUrl !== "string"
    )
        return undefined;
    const apiMessage = body.message;
    return new PaymentRequiredError(
        body.code as PaymentRequiredError["errorCode"],
        (_link, isApiResponse) =>
            isApiResponse ? apiMessage : (error.chatMessage ?? apiMessage),
        body.fixUrl,
        false,
        402,
        Number(new Headers(error.headers).get("retry-after")) || undefined,
    );
}

/** Replays an error response already handled by the detached executor. */
function replayFailedResponse(error: GenerationErrorSnapshot): Response {
    const status =
        error.httpStatus >= 400 && error.httpStatus <= 599
            ? error.httpStatus
            : 502;
    const headers = new Headers(error.headers);
    const body = error.body.buffer.slice(
        error.body.byteOffset,
        error.body.byteOffset + error.body.byteLength,
    ) as ArrayBuffer;
    return new Response(body, { status, headers });
}

/**
 * Runs after generationAccess. Only requests made with the same API key (or
 * account, without a key) share a running generation, so whatever the run
 * returns, a refusal included, belongs to every caller that joined it.
 * Finished results are shared with everyone through the cache.
 */
export const deduplicateGeneration = createMiddleware<DeduplicationEnv>(
    async (c, next) => {
        if (c.var.track?.streamRequested === true) {
            return next();
        }

        const cache = c.var.generationCache;
        if (!cache || !c.env.GENERATION_COORDINATOR) {
            c.get("log").error(
                "Generation cache identity or coordinator binding is missing",
            );
            throw new HTTPException(503, {
                message: "Generation coordination is unavailable",
            });
        }

        const caller = c.var.auth.apiKey?.id ?? c.var.auth.requireUser().id;
        const name = await hashGenerationCacheIdentity(
            cache.adapter.storage,
            `${caller}:${cache.key}`,
        );
        const stub = c.env.GENERATION_COORDINATOR.getByName(name);
        const replay = await createJob(c, cache.adapter, cache.key);
        const { job } = replay;
        const asyncRequested =
            cache.adapter.storage === "media" &&
            !c.var.generationRequestUrl &&
            c.req
                .header("prefer")
                ?.split(",")
                .some((part) =>
                    /^respond-async(?:\s*;.*)?$/i.test(part.trim()),
                );
        if (asyncRequested) {
            try {
                const status = await stub.submit(job, replay.body);
                if (c.var.track) c.var.track.detachedExecutionTracked = true;
                const url = `${getPublicOrigin(c)}/v1/jobs/${name}`;
                return c.json({ id: name, status, status_url: url }, 202, {
                    Location: url,
                    "Retry-After": "5",
                    "Preference-Applied": "respond-async",
                    "Cache-Control": "private, no-store",
                });
            } catch (error) {
                c.get("log").error("Async generation submission failed");
                throw new HTTPException(503, {
                    message: "Generation coordination is unavailable",
                    cause: error,
                });
            }
        }
        let outcome: GenerationOutcome | undefined;
        let coordinationError: HTTPException | undefined;
        try {
            // A Response body is a byte stream, which RPC streams with flow
            // control instead of serializing it into the 32 MiB-capped call.
            outcome = (await stub.startAndWait(
                job,
                replay.body,
            )) as GenerationOutcome;
        } catch (error) {
            const rpcError = error as Error & {
                durableObjectReset?: boolean;
                overloaded?: boolean;
                retryable?: boolean;
            };
            c.get("log").error(
                "Generation coordination failed before completion",
                {
                    durableObjectReset: rpcError?.durableObjectReset === true,
                    overloaded: rpcError?.overloaded === true,
                    retryable: rpcError?.retryable === true,
                },
            );
            // The run may still be going and will bill this request, so wait
            // for it once. join() never starts a run; Cloudflare advises
            // against calling again after an overload. A stub that threw
            // stays broken, so join through a new one.
            const joined = rpcError?.overloaded
                ? null
                : ((await c.env.GENERATION_COORDINATOR.getByName(name)
                      .join(job.cache)
                      .catch(() => null)) as GenerationOutcome | null);
            if (joined) {
                outcome = joined;
            } else {
                coordinationError = new HTTPException(503, {
                    message: "Generation coordination is unavailable",
                    cause: error,
                });
            }
        }
        if (outcome?.status === "uncached") {
            if (c.var.track) c.var.track.detachedExecutionTracked = true;
            return new Response(outcome.body, { headers: outcome.headers });
        }
        if (outcome?.status === "failed") {
            if (c.var.track) c.var.track.detachedExecutionTracked = true;
            const refusal = paymentRefusal(outcome.error);
            if (refusal) throw refusal;
            return replayFailedResponse(outcome.error);
        }
        // A fresh generation was already tracked and billed inside the
        // detached executor; the outer caller must not emit a second usage
        // row for it (it used to be suppressed by the unconditional HIT).
        if (outcome?.status === "generated" && c.var.track) {
            c.var.track.detachedExecutionTracked = true;
        }

        // An RPC failure may happen after the result was saved. Only read it,
        // retrying a failed read briefly; never restart the coordinator or
        // execute another generation here.
        let response: Response | null;
        try {
            response = await readCache(
                c as unknown as Context<GenerationCacheEnv>,
                cache.adapter,
                cache.key,
                "completed_read",
            );
        } catch (error) {
            throw (
                coordinationError ??
                new HTTPException(503, {
                    message: "Generation cache is temporarily unavailable",
                    cause: error,
                })
            );
        }
        if (!response) {
            throw (
                coordinationError ??
                new HTTPException(503, {
                    message:
                        "Generation completed without a durable cache entry",
                })
            );
        }
        // A job that ran a provider and wrote a fresh cache entry was a MISS
        // for this requester; only pre-existing entries are HITs.
        const cacheStatus = outcome?.status === "generated" ? "MISS" : "HIT";
        c.header("X-Cache", cacheStatus);
        response.headers.set("X-Cache", cacheStatus);
        return response;
    },
);
