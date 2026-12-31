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

import { extractUpstreamMessage } from "@shared/error.ts";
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
    unit_price?: number;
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
    // The hour counts from admission, so a resumed job keeps it; a caller's
    // own shorter limit counts from this attempt.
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
        queued = { status_url, response_url, unit_price: job?.unitPrice };
        await job?.onSubmitted(JSON.stringify(queued));
    }

    // Fal still runs and bills a job we stop polling, so a failed or
    // unreadable status read only skips that poll, until the deadline. Fal
    // reports a failed job as COMPLETED; its result read then returns the
    // error, which is why that read retries only twice. Fast image jobs
    // finish in seconds.
    while (true) {
        await sleep(
            Math.min(
                Date.now() - started < 10_000 ? 1000 : 5000,
                Math.max(0, deadline - Date.now()),
            ),
        );
        const polled = await falFetch(apiKey, deadline, {
            method: "GET",
            url: queued.status_url,
        })
            .then(
                (response) =>
                    response.json() as Promise<FalQueueStatusResponse>,
            )
            .catch((error: unknown) => {
                if (
                    error instanceof FalError &&
                    !isTransient(error.status ?? 502)
                )
                    throw error;
                if (Date.now() >= deadline) {
                    throw new FalError("fal.ai job timed out", 504);
                }
                return undefined;
            });
        if (!polled?.status) continue;
        const { status, error } = polled;
        if (status === "COMPLETED") {
            return falFetch(
                apiKey,
                deadline,
                { method: "GET", url: queued.response_url },
                2,
            );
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

async function falFetch(
    apiKey: string,
    deadline: number,
    args: {
        method: "GET" | "POST";
        url: string;
        body?: Record<string, unknown>;
    },
    retries = 0,
): Promise<Response> {
    const headers: Record<string, string> = {
        Authorization: `Key ${apiKey}`,
    };
    if (args.body) headers["Content-Type"] = "application/json";

    for (let attempt = 0; ; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new FalError("fal.ai job timed out", 504);
        const response = await fetch(args.url, {
            method: args.method,
            headers,
            body: args.body ? JSON.stringify(args.body) : undefined,
            signal: AbortSignal.timeout(remaining),
        }).catch((error: unknown) => error as Error);
        if (response instanceof Response && response.ok) return response;
        const transient =
            !(response instanceof Response) || isTransient(response.status);
        if (transient && attempt < retries) {
            if (response instanceof Response)
                await response.body?.cancel().catch(() => undefined);
            await sleep(1000);
            continue;
        }
        if (!(response instanceof Response)) {
            throw new FalError(
                `fal.ai ${args.method} ${args.url} failed: ${response.message}`,
                Date.now() >= deadline ? 504 : 502,
            );
        }
        // Kept whole: rejected-after-generation checks read it to bill.
        // A fal 4xx keeps its status; any fal 5xx is our bad gateway.
        const text = await response.text().catch(() => "");
        throw new FalError(
            (text && extractUpstreamMessage(text)) ||
                `fal.ai ${args.method} failed (HTTP ${response.status})`,
            response.status >= 500 ? 502 : response.status,
            text,
        );
    }
}

function isTransient(status: number): boolean {
    return status === 429 || status >= 500;
}
