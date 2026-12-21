/**
 * Generic fal.ai queue API client for generation models.
 *
 * Contract confirmed against fal.ai docs (no precedent client existed in this
 * repo before this file): submit to POST https://queue.fal.run/{endpoint},
 * auth via "Authorization: Key $FAL_KEY", poll the returned status_url until
 * COMPLETED, then fetch the returned response_url for the result.
 * fal.ai's 3D-generation models consistently return the mesh under a
 * `model_mesh: { url, content_type, file_name, file_size }` field (confirmed
 * for fal-ai/triposr and fal-ai/trellis/multi; assumed for the others —
 * verify against each model's /api docs page if output extraction fails).
 */

import { sleep } from "../../image/util.ts";
import { providerJob } from "../../image/utils/providerJob.ts";
import { getModel3dEnv } from "../env.ts";

const QUEUE_BASE = "https://queue.fal.run";
// Matches the generation coordinator, which resumes a saved job until then.
const MAX_WAIT_MS = 60 * 60_000;

export class FalError extends Error {
    constructor(
        message: string,
        readonly status?: number,
        readonly responseBody?: string,
    ) {
        super(message);
        this.name = "FalError";
    }
}

interface FalQueueJob {
    status_url: string;
    response_url: string;
}

interface FalQueueStatusResponse {
    status?: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
    error?: string;
}

export interface FalModelMesh {
    url: string;
    content_type?: string;
    file_name?: string;
    file_size?: number;
}

export interface RunFalJobOptions {
    endpoint: string;
    input: Record<string, unknown>;
    /** Gives up sooner than the shared 60-minute limit. */
    timeoutMs?: number;
}

function requireFalApiKey(): string {
    const apiKey = getModel3dEnv("FAL_KEY");
    if (!apiKey) {
        throw new FalError("FAL_KEY environment variable is required");
    }
    return apiKey;
}

export async function runFalJob(
    opts: RunFalJobOptions,
    apiKey = requireFalApiKey(),
): Promise<Record<string, unknown>> {
    return (await runFalJobResponse(opts, apiKey)).json();
}

/** Preserve the result headers for callers that use fal's reported billing units. */
export async function runFalJobResponse(
    opts: RunFalJobOptions,
    apiKey = requireFalApiKey(),
): Promise<Response> {
    const job = providerJob.getStore();
    const started = Date.now();
    const deadline = Math.min(
        (job?.admittedAt ?? started) + MAX_WAIT_MS,
        started + (opts.timeoutMs ?? MAX_WAIT_MS),
    );
    // A rejoin after a generation step's cutoff polls the saved job instead
    // of paying for a second one.
    let queued = job?.id ? (JSON.parse(job.id) as FalQueueJob) : undefined;
    if (!queued) {
        const submitted = await falFetch(apiKey, deadline, {
            method: "POST",
            url: `${QUEUE_BASE}/${opts.endpoint}`,
            body: opts.input,
        });
        const { status_url, response_url } = (await submitted
            .json()
            .catch(() => ({}))) as Partial<FalQueueJob>;
        if (!status_url || !response_url) {
            throw new FalError("fal.ai returned no job URLs", 502);
        }
        queued = { status_url, response_url };
        await job?.onSubmitted(JSON.stringify(queued));
    }

    // Fal still runs and bills a job we stop polling, so reads retry and the
    // job is never submitted again. Fast image jobs finish within seconds.
    while (true) {
        await sleep(Date.now() - started < 10_000 ? 1000 : 5000);
        const polled = await falRead(apiKey, deadline, queued.status_url);
        const { status, error } = (await polled
            .json()
            .catch(() => ({}))) as FalQueueStatusResponse;
        if (status === "COMPLETED") {
            return falRead(apiKey, deadline, queued.response_url);
        }
        if (status !== "IN_QUEUE" && status !== "IN_PROGRESS") {
            throw new FalError(
                error || `fal.ai job ended with status ${status}`,
                502,
            );
        }
    }
}

// fal.ai's 3D models use either `model_mesh` (triposr, trellis/multi, rodin,
// tripo3d) or `model_glb` (trellis-2, hunyuan-3d) for the primary output file
// — confirmed per-model via each endpoint's /api docs page, no single
// consistent field name across all of fal's 3D catalog.
export function extractFalModelMesh(
    result: Record<string, unknown>,
): FalModelMesh {
    const modelMesh = (result.model_mesh ?? result.model_glb) as
        | FalModelMesh
        | undefined;
    if (!modelMesh?.url) {
        throw new FalError(
            "fal.ai 3D generation succeeded but model_mesh/model_glb output is missing",
        );
    }
    return modelMesh;
}

async function falRead(apiKey: string, deadline: number, url: string) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await falFetch(apiKey, deadline, { method: "GET", url });
        } catch (error) {
            const transient =
                !(error instanceof FalError) || error.status === 502;
            if (!transient || attempt >= 2) throw error;
            await sleep(1000);
        }
    }
}

async function falFetch(
    apiKey: string,
    deadline: number,
    args: {
        method: "GET" | "POST";
        url: string;
        body?: Record<string, unknown>;
    },
): Promise<Response> {
    const headers: Record<string, string> = {
        Authorization: `Key ${apiKey}`,
    };
    if (args.body) headers["Content-Type"] = "application/json";

    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new FalError("fal.ai job timed out", 504);
    const response = await fetch(args.url, {
        method: args.method,
        headers,
        body: args.body ? JSON.stringify(args.body) : undefined,
        signal: AbortSignal.timeout(remaining),
    });

    if (!response.ok) {
        const text = await response.text().catch(() => "<no body>");
        throw new FalError(
            `fal.ai ${args.method} ${args.url} failed (HTTP ${response.status}): ${text}`,
            classifyFalHttpStatus(response.status),
            text,
        );
    }
    return response;
}

export function classifyFalHttpStatus(httpStatus: number): number {
    // 429 → 429 so clients can back off. 400/422 → pass through (input
    // validation). Other 4xx and all 5xx → 502 (our config / upstream outage).
    if (httpStatus === 429) return 429;
    if (httpStatus === 400 || httpStatus === 422) return httpStatus;
    return 502;
}
