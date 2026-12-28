/**
 * InferencePort 3D generation client.
 *
 * POST /v1/3d/generations submits an async job. The client polls
 * GET /v1/3d/jobs/{job_id} until data[0].model_glb_b64_bytes or
 * data[0].model_ply_b64_bytes is ready.
 *
 * Confirmed model values: "trellis2", "asset-harvester".
 * Confirmed output fields:
 *   - trellis2: data[0].model_glb_b64_bytes
 *   - asset-harvester: data[0].model_ply_b64_bytes, data[0].orbit_video_b64_bytes
 * Confirmed pricing: $0.24/$0.29/$0.35 for trellis2 low/medium/high.
 */

import { sleep } from "../../image/util.ts";
import { getModel3dEnv } from "../env.ts";

const API_BASE = "https://api.inferenceport.ai/v1";
const POLL_INTERVAL_MS = 5_000;
const JOB_TIMEOUT_MS = 5 * 60 * 1_000;

export class InferenceportError extends Error {
    constructor(
        message: string,
        readonly status?: number,
        readonly responseBody?: string,
    ) {
        super(message);
        this.name = "InferenceportError";
    }
}

// Output payload nested under data[0] (confirmed via live API test).
interface InferenceportJobData {
    model_glb_b64_bytes?: string;
    model_ply_b64_bytes?: string;
    orbit_video_b64_bytes?: string;
}

interface InferenceportSubmitResponse {
    job_id?: string;
}

interface InferenceportJobResponse {
    status?:
        | "pending"
        | "processing"
        | "queued"
        | "running"
        | "completed"
        | "failed"
        | "refunded";
    data?: InferenceportJobData[];
    error?: string;
    usage?: { payg_credits_charged?: number };
}

interface RunOptions {
    model: string;
    imageUrls: string[];
    prompt?: string;
    resolution?: "low" | "medium" | "high" | "ultra";
    /** How long to wait for the job; defaults to five minutes. */
    timeoutMs?: number;
}

export interface InferenceportResult {
    glbBase64?: string;
    plyBase64?: string;
    orbitVideoBase64?: string;
    cost?: number;
}

function requireInferenceportToken(): string {
    const token = getModel3dEnv("INFERENCEPORT_API_KEY");
    if (!token) {
        throw new InferenceportError(
            "INFERENCEPORT_API_KEY environment variable is required",
        );
    }
    return token;
}

function buildBody(opts: RunOptions): Record<string, unknown> {
    const body: Record<string, unknown> = {
        model: opts.model,
        image_urls: opts.imageUrls,
    };
    if (opts.prompt) body.prompt = opts.prompt;
    if (opts.resolution) body.resolution = opts.resolution;
    return body;
}

// Pollinations keeps its synchronous public response while the provider job
// runs asynchronously, avoiding InferencePort's synchronous transport timeout.
export async function runInferenceport(
    opts: RunOptions,
): Promise<InferenceportResult> {
    const token = requireInferenceportToken();
    const timeoutMs = opts.timeoutMs ?? JOB_TIMEOUT_MS;
    const deadline: Deadline = {
        at: Date.now() + timeoutMs,
        message: `InferencePort generation timed out after ${timeoutMs / 1_000} seconds`,
    };
    const submission = await inferenceportFetch<InferenceportSubmitResponse>(
        token,
        "POST",
        "/3d/generations",
        deadline,
        buildBody(opts),
    );

    if (!submission.job_id) {
        throw new InferenceportError("InferencePort returned no job ID", 502);
    }

    while (true) {
        const job = await inferenceportFetch<InferenceportJobResponse>(
            token,
            "GET",
            `/3d/jobs/${submission.job_id}`,
            deadline,
        );

        if (job.status === "completed") {
            const cost = job.usage?.payg_credits_charged;
            if (cost !== undefined && (!Number.isFinite(cost) || cost < 0)) {
                throw new InferenceportError(
                    "InferencePort returned an invalid charge",
                    502,
                );
            }
            // Each adapter checks for the output it needs, so an adapter that
            // bills the provider's charge can still bill it without output.
            const output = job.data?.[0];
            return {
                glbBase64: output?.model_glb_b64_bytes,
                plyBase64: output?.model_ply_b64_bytes,
                orbitVideoBase64: output?.orbit_video_b64_bytes,
                cost,
            };
        }
        if (job.status === "failed" || job.status === "refunded") {
            throw new InferenceportError(
                job.error || "InferencePort generation failed",
                502,
            );
        }
        if (
            job.status !== "pending" &&
            job.status !== "processing" &&
            job.status !== "queued" &&
            job.status !== "running"
        ) {
            throw new InferenceportError(
                "InferencePort returned an invalid job status",
                502,
            );
        }

        await sleep(Math.min(POLL_INTERVAL_MS, remainingTime(deadline)));
    }
}

interface Deadline {
    at: number;
    message: string;
}

async function inferenceportFetch<T>(
    token: string,
    method: "GET" | "POST",
    path: string,
    deadline: Deadline,
    body?: Record<string, unknown>,
): Promise<T> {
    const url = `${API_BASE}${path}`;
    const signal = AbortSignal.timeout(remainingTime(deadline));
    let response: Response;
    try {
        response = await fetch(url, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            signal,
        });
    } catch (error) {
        if (signal.aborted || Date.now() >= deadline.at) {
            throw new InferenceportError(deadline.message, 504);
        }
        // A dropped status check says nothing about the job. Ask again.
        if (method === "GET") {
            await sleep(Math.min(POLL_INTERVAL_MS, remainingTime(deadline)));
            return inferenceportFetch<T>(token, method, path, deadline);
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new InferenceportError(
            `InferencePort ${method} ${url} failed: ${message}`,
            502,
        );
    }

    // A failed status check does not mean the generation failed. Never resubmit.
    if (method === "GET" && (response.status >= 500 || response.status === 429)) {
        await response.body?.cancel();
        await sleep(Math.min(POLL_INTERVAL_MS, remainingTime(deadline)));
        return inferenceportFetch<T>(token, method, path, deadline);
    }

    if (!response.ok) {
        const text = await response.text().catch(() => "<no body>");
        throw new InferenceportError(
            `InferencePort ${method} ${url} failed (HTTP ${response.status}): ${text}`,
            classifyInferenceportHttpStatus(response.status),
            text,
        );
    }
    return (await response.json()) as T;
}

function remainingTime(deadline: Deadline): number {
    const remaining = deadline.at - Date.now();
    if (remaining <= 0) {
        throw new InferenceportError(deadline.message, 504);
    }
    return remaining;
}

export function classifyInferenceportHttpStatus(httpStatus: number): number {
    // 400/422 are request validation failures and should not count against
    // model health. 429 → 429 (rate limit). 402 → 402 (credits).
    if (httpStatus === 400 || httpStatus === 422) return 400;
    if (httpStatus === 429 || httpStatus === 402) return httpStatus;
    // Other 4xx/5xx indicate our config or an upstream outage.
    return 502;
}
