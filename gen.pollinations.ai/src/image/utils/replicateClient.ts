import { UpstreamError } from "@shared/error.ts";
/**
 * Generic Replicate prediction client.
 *
 * Durable jobs submit asynchronously. Other callers wait up to 60s on
 * submission, then poll in process.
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
export const REPLICATE_DEADLINE_MS = 60 * 60_000;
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
    return error instanceof ReplicateError
        ? UpstreamError.fromProvider(error.status ?? 500, {
              message: `${messagePrefix}: ${explainReplicateError(error.message)}`,
              responseBody: error.responseBody,
              requestUrl: error.url ? new URL(error.url) : undefined,
          })
        : error;
}

export interface ReplicatePrediction<TOutput> {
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

function replicateToken() {
    const token = getImageEnv("REPLICATE_API_TOKEN");
    if (!token)
        throw new Error("REPLICATE_API_TOKEN environment variable is required");
    return token;
}

export async function submitReplicatePrediction<TOutput>(
    { model, version, input, signal }: RunOptions<unknown>,
    deadlineAt: number,
    wait = false,
) {
    const seconds = Math.ceil((deadlineAt - Date.now()) / 1000);
    if (seconds < 5)
        throw new ReplicateError("Prediction deadline exceeded", 504);
    // Two endpoints: POST /v1/models/{owner}/{name}/predictions for official
    // models (no version), POST /v1/predictions for pinned version in body.
    const url = version
        ? `${API_BASE}/predictions`
        : `${API_BASE}/models/${model}/predictions`;
    const body: Record<string, unknown> = { input };
    if (version) body.version = version;

    return replicateFetch<ReplicatePrediction<TOutput>>(replicateToken(), {
        method: "POST",
        url,
        body,
        prefer: wait ? `wait=${PREFER_WAIT_SECONDS}` : undefined,
        signal,
        cancelAfter: seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`,
    });
}

export function pollReplicateOnce<TOutput>(
    id: string,
    signal?: AbortSignal,
    url?: string,
) {
    return replicateFetch<ReplicatePrediction<TOutput>>(replicateToken(), {
        method: "GET",
        url: url || `${API_BASE}/predictions/${encodeURIComponent(id)}`,
        signal,
    });
}

export function predictionPending(prediction: ReplicatePrediction<unknown>) {
    return (
        prediction.status === "starting" || prediction.status === "processing"
    );
}

export async function runReplicatePrediction<TInput, TOutput>(
    opts: RunOptions<TInput>,
): Promise<RunResult<TOutput>> {
    const job = providerJob.getStore();
    const deadlineAt = (job?.admittedAt ?? Date.now()) + REPLICATE_DEADLINE_MS;
    let prediction: ReplicatePrediction<TOutput> = job?.id
        ? { id: job.id, status: "processing" }
        : await submitReplicatePrediction<TOutput>(opts, deadlineAt, !job);
    if (job && !job.id && predictionPending(prediction)) {
        if (!prediction.id)
            throw new Error("Replicate returned no prediction id");
        await job.onSubmitted(prediction.id);
    }
    let pollImmediately = Boolean(job?.id);
    const { id, urls } = prediction;
    while (predictionPending(prediction)) {
        const remainingMs = deadlineAt - Date.now();
        if (!pollImmediately && remainingMs > 0)
            await sleep(Math.min(POLL_INTERVAL_MS, remainingMs));
        pollImmediately = false;
        if (Date.now() >= deadlineAt) {
            await cancelReplicatePrediction(
                replicateToken(),
                urls?.cancel || `${API_BASE}/predictions/${id}/cancel`,
            );
            throw new ReplicateError(
                `Replicate prediction ${id} timed out after 60m (status=${prediction.status})`,
                504,
            );
        }
        prediction = await pollReplicateOnce<TOutput>(
            id,
            opts.signal,
            urls?.get,
        );
    }
    return replicateResult(prediction);
}

export function replicateResult<TOutput>(
    prediction: ReplicatePrediction<TOutput>,
): RunResult<TOutput> {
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
        // 429 passes through so clients can back off. Everything else upstream
        // (auth, validation of our request, Replicate outages) maps to 502 —
        // the failure is on our side of the boundary, not the user's input.
        throw new ReplicateError(
            `Replicate ${args.method} ${args.url} failed (HTTP ${response.status}): ${text}`,
            classifyReplicateHttpStatus(response.status),
            args.url,
            text,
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
    // 429 → 429 so clients can back off.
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
