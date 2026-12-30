import { UpstreamError } from "@shared/error.ts";
/**
 * Generic Replicate prediction client.
 *
 * Saves the prediction id before polling every 5s until the prediction reaches
 * a terminal status. Token from REPLICATE_API_TOKEN.
 *
 * Replicate has no public token CRUD API — rotation is semi-automated via
 * tools/scripts/rotation/rotate-genai-replicate.sh.
 */

import { getImageEnv } from "../env.ts";
import { sleep } from "../util.ts";
import { providerJob } from "./providerJob.ts";

const API_BASE = "https://api.replicate.com/v1";
const PREFER_WAIT_SECONDS = 60;
const POLL_INTERVAL_MS = 5000;
// One deadline controls both Replicate's Cancel-After header and local polling
// so the upstream and Worker ceilings cannot drift apart.
// Allow queue time in addition to Replicate's default 30-minute runtime.
const DEFAULT_PREDICTION_DEADLINE_MINUTES = 60;
const CANCEL_REQUEST_TIMEOUT_MS = 5000;

export class ReplicateError extends Error {
    /**
     * `url` is the Replicate endpoint the failing request targeted. Callers
     * thread it into UpstreamError.requestUrl so error tracking records an
     * upstream host even for network-level failures ("Network connection
     * lost"), which otherwise surface as bare TypeErrors with no context.
     */
    constructor(
        message: string,
        readonly status?: number,
        readonly url?: string,
        readonly responseBody?: string,
        readonly retryAfter?: string,
    ) {
        super(message);
        this.name = "ReplicateError";
    }
}

// Seedance rejects small reference videos with an opaque provider message.
const VIDEO_PIXEL_FLOOR =
    /video pixel count .* greater than or equal to (\d+)/i;

function explainReplicateError(message: string): string {
    const floor = message.match(VIDEO_PIXEL_FLOOR)?.[1];
    return floor
        ? `Reference video is too small: each frame needs at least ${floor} pixels (854x480 or larger). Upscale the clip and try again.`
        : message;
}

/** Preserve non-Replicate failures; map classified provider failures once. */
export function toReplicateUpstreamError(
    error: unknown,
    messagePrefix: string,
): unknown {
    if (!(error instanceof ReplicateError)) return error;
    const options = {
        message: `${messagePrefix}: ${explainReplicateError(error.message)}`,
        responseBody: error.responseBody,
        requestUrl: error.url ? new URL(error.url) : undefined,
    };
    if (error.status === 429 && error.retryAfter) {
        return new UpstreamError(503, {
            ...options,
            upstreamStatus: 429,
            errorCode: "provider_rate_limit",
            upstreamHeaders: { "retry-after": error.retryAfter },
        });
    }
    return UpstreamError.fromProvider(error.status ?? 500, options);
}

interface ReplicatePrediction<TOutput> {
    id: string;
    status:
        | "starting"
        | "processing"
        | "succeeded"
        | "failed"
        | "canceled"
        | "aborted";
    output?: TOutput;
    error?: string | null;
    urls?: { get?: string; cancel?: string };
    metrics?: {
        predict_time?: number;
        video_output_duration_seconds?: number;
        resolution_target?: string;
        billing?: {
            resolution_target?: string;
            video_output_duration_seconds?: number;
            draft?: boolean;
        };
        image_input_megapixel_count?: number;
        image_output_megapixel_count?: number;
    };
}

interface RunOptions<TInput> {
    model: string;
    version?: string;
    input: TInput;
    signal?: AbortSignal;
}

interface RunResult<TOutput> {
    output: TOutput;
    id: string;
    predictTimeSeconds: number;
    videoOutputDurationSeconds?: number;
    videoResolutionTarget?: string;
    videoBilling?: {
        resolution_target?: string;
        video_output_duration_seconds?: number;
        draft?: boolean;
    };
    imageInputMegapixels?: number;
    imageOutputMegapixels?: number;
}

export async function runReplicatePrediction<TInput, TOutput>(
    opts: RunOptions<TInput>,
): Promise<RunResult<TOutput>> {
    const token = getImageEnv("REPLICATE_API_TOKEN");
    if (!token) {
        throw new Error("REPLICATE_API_TOKEN environment variable is required");
    }

    const { model, version, input, signal } = opts;
    const job = providerJob.getStore();
    const now = Date.now();
    const deadlineAt =
        (job?.admittedAt ?? now) + DEFAULT_PREDICTION_DEADLINE_MINUTES * 60_000;
    const seconds = Math.floor((deadlineAt - now) / 1000);
    // Replicate accepts Cancel-After values of at least five seconds.
    if (!job?.id && seconds < 5)
        throw new ReplicateError("Prediction deadline exceeded", 504);

    // Two endpoints: POST /v1/models/{owner}/{name}/predictions for official
    // models (no version), POST /v1/predictions for pinned version in body.
    const url = version
        ? `${API_BASE}/predictions`
        : `${API_BASE}/models/${model}/predictions`;
    const body: Record<string, unknown> = { input };
    if (version) body.version = version;

    let prediction: ReplicatePrediction<TOutput> = job?.id
        ? { id: job.id, status: "processing" }
        : await replicateFetch<ReplicatePrediction<TOutput>>(token, {
              method: "POST",
              url,
              body,
              prefer: job ? undefined : `wait=${PREFER_WAIT_SECONDS}`,
              signal,
              cancelAfter:
                  seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`,
          });
    if (
        job &&
        !job.id &&
        (prediction.status === "starting" || prediction.status === "processing")
    ) {
        if (!prediction.id)
            throw new Error("Replicate returned no prediction id");
        await job.onSubmitted(prediction.id);
    }
    const pollUrl =
        prediction.urls?.get || `${API_BASE}/predictions/${prediction.id}`;
    const cancelUrl =
        prediction.urls?.cancel ||
        `${API_BASE}/predictions/${prediction.id}/cancel`;

    let pollDelay = job?.id ? 0 : POLL_INTERVAL_MS;
    while (
        prediction.status === "starting" ||
        prediction.status === "processing"
    ) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
            await cancelReplicatePrediction(token, cancelUrl);
            throw new ReplicateError(
                `Replicate prediction ${prediction.id} timed out after ${DEFAULT_PREDICTION_DEADLINE_MINUTES}m (status=${prediction.status})`,
                504,
            );
        }
        if (pollDelay) await sleep(Math.min(pollDelay, remainingMs));
        if (Date.now() >= deadlineAt) continue;
        pollDelay = POLL_INTERVAL_MS;
        try {
            prediction = await replicateFetch<ReplicatePrediction<TOutput>>(
                token,
                {
                    method: "GET",
                    url: pollUrl,
                    signal,
                },
            );
        } catch (error) {
            // A poll throttle leaves the submitted prediction running. Wait for
            // that same ID within its deadline and never repeat the create POST.
            if (
                !(error instanceof ReplicateError) ||
                error.status !== 429 ||
                !error.retryAfter
            )
                throw error;
            const seconds = Number(error.retryAfter);
            const delay = Number.isNaN(seconds)
                ? Date.parse(error.retryAfter) - Date.now()
                : seconds * 1000;
            pollDelay = Math.max(POLL_INTERVAL_MS, delay);
        }
    }

    if (
        prediction.status === "failed" ||
        prediction.status === "canceled" ||
        prediction.status === "aborted"
    ) {
        const message = prediction.error || `Prediction ${prediction.status}`;
        throw new ReplicateError(
            message,
            // Replicate uses aborted before a deadline-started prediction runs
            // and canceled after it starts, so both are gateway timeouts here.
            prediction.status === "canceled" || prediction.status === "aborted"
                ? 504
                : classifyReplicatePredictionError(message),
        );
    }
    if (prediction.output === undefined || prediction.output === null) {
        throw new ReplicateError("Prediction succeeded but output is missing");
    }

    return {
        output: prediction.output,
        id: prediction.id,
        predictTimeSeconds: prediction.metrics?.predict_time ?? 0,
        videoOutputDurationSeconds:
            prediction.metrics?.video_output_duration_seconds,
        videoBilling: prediction.metrics?.billing,
        videoResolutionTarget: prediction.metrics?.resolution_target,
        imageInputMegapixels: prediction.metrics?.image_input_megapixel_count,
        imageOutputMegapixels: prediction.metrics?.image_output_megapixel_count,
    };
}

async function cancelReplicatePrediction(
    token: string,
    cancelUrl: string,
): Promise<void> {
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            replicateFetch<unknown>(token, {
                method: "POST",
                url: cancelUrl,
                signal: controller.signal,
            }),
            new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => {
                    controller.abort();
                    reject(new Error("Replicate cancellation timed out"));
                }, CANCEL_REQUEST_TIMEOUT_MS);
            }),
        ]);
    } catch {
        // Best effort only: preserve the original timeout response. The
        // create-time Cancel-After header remains the cleanup safety net.
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
}

// Replicate also reports the reset in the JSON detail when no header is sent.
// https://replicate.com/docs/topics/predictions/rate-limits
function replicateRetryAfter(
    header: string | null,
    body: string,
): string | undefined {
    if (header && /^\d+$/.test(header)) return header;
    if (header) {
        const date = new Date(header);
        if (Number.isFinite(date.getTime()) && date.toUTCString() === header)
            return header;
    }
    try {
        const { detail } = JSON.parse(body);
        if (typeof detail === "string")
            return /^Request was throttled\. Your rate limit resets in ~(\d+)s\.$/.exec(
                detail,
            )?.[1];
    } catch {
        // An unrecognized 429 may be a quota failure.
    }
    return undefined;
}

async function replicateFetch<T>(
    token: string,
    args: {
        method: "GET" | "POST";
        url: string;
        body?: Record<string, unknown>;
        prefer?: string;
        cancelAfter?: string;
        signal?: AbortSignal;
    },
): Promise<T> {
    const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
    };
    if (args.body) headers["Content-Type"] = "application/json";
    if (args.prefer) headers.Prefer = args.prefer;
    if (args.cancelAfter) headers["Cancel-After"] = args.cancelAfter;

    let response: Response;
    try {
        response = await fetch(args.url, {
            method: args.method,
            headers,
            body: args.body ? JSON.stringify(args.body) : undefined,
            signal: args.signal,
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ReplicateError(
            `Replicate ${args.method} ${args.url} network failure: ${message}`,
            args.signal?.aborted ? 504 : 502,
            args.url,
        );
    }

    if (!response.ok) {
        const text = await response.text().catch(() => "<no body>");
        // Keep the provider delay so the gateway can identify temporary throttling.
        throw new ReplicateError(
            `Replicate ${args.method} ${args.url} failed (HTTP ${response.status}): ${text}`,
            classifyReplicateHttpStatus(response.status),
            args.url,
            text,
            response.status === 429
                ? replicateRetryAfter(response.headers.get("retry-after"), text)
                : undefined,
        );
    }
    try {
        return (await response.json()) as T;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ReplicateError(
            `Replicate ${args.method} ${args.url} response read failed: ${message}`,
            502,
            args.url,
        );
    }
}

export function classifyReplicateHttpStatus(httpStatus: number): number {
    // Preserve 429 for toReplicateUpstreamError.
    // 400/422 → pass through; Replicate uses these for input validation
    // (bad model params, invalid image url, etc.) — surfacing them lets
    // the user fix their request instead of seeing a generic 502.
    // Other 4xx (401/403/404) and all 5xx → 502 (our config / upstream outage).
    if (httpStatus === 429) return 429;
    if (httpStatus === 400 || httpStatus === 422) return httpStatus;
    return 502;
}

/**
 * Replicate returns prediction failures as HTTP 200 + error string with no
 * structured code field. Patterns observed in our prod logs:
 * - E005 / "flagged as sensitive" — Seedance content filter (400)
 * - E006 — Seedance invalid input (400)
 * - "Input validation error:" — Replicate's input URL fetcher (400)
 * - "cannot identify image file" — malformed image input (400)
 * - E003 / E004 / "unavailable due to high demand" — provider capacity
 *   models (503, so monitoring separates provider capacity from our bugs)
 * - deadline / timeout messages — upstream execution deadline (504)
 * Default 500 keeps new failure modes loud.
 */
export function classifyReplicatePredictionError(message: string): number {
    if (/\bE006\b/i.test(message)) return 400;
    if (/\bE005\b|flagged as sensitive/i.test(message)) return 400;
    if (/^Input validation error:/i.test(message)) return 400;
    if (/cannot identify image file/i.test(message)) return 400;
    if (/no face found/i.test(message)) return 400;
    if (/\bE00[34]\b|unavailable due to high demand/i.test(message)) return 503;
    if (/\bdeadline\b|\btimed?\s*out\b|\btimeout\b/i.test(message)) return 504;
    return 500;
}
