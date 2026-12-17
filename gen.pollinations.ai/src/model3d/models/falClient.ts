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
import { getModel3dEnv } from "../env.ts";

const QUEUE_BASE = "https://queue.fal.run";
const POLL_INTERVAL_MS = 5000;
const FAL_FETCH_TIMEOUT_MS = 30_000;

function assertFalQueueUrl(rawUrl: string): string {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new FalError("fal.ai returned an invalid queue URL", 502);
    }
    const host = parsed.hostname.toLowerCase();
    if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        (host !== "queue.fal.run" && !host.endsWith(".fal.run"))
    ) {
        throw new FalError(
            "fal.ai returned a queue URL outside *.fal.run",
            502,
        );
    }
    return parsed.toString();
}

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

interface FalQueueSubmitResponse {
    status_url: string;
    response_url: string;
}

interface FalQueueStatusResponse {
    status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";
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
    const submitted = await falFetch(apiKey, {
        method: "POST",
        url: `${QUEUE_BASE}/${opts.endpoint}`,
        body: opts.input,
    });
    const submission = (await submitted.json()) as FalQueueSubmitResponse;
    const statusUrl = assertFalQueueUrl(submission.status_url);
    const responseUrl = assertFalQueueUrl(submission.response_url);

    // Fal still runs and bills a job we stop polling, so wait until it
    // finishes. The durable generation alarm bounds the wait.
    while (true) {
        await sleep(POLL_INTERVAL_MS);
        const polled = await falFetch(apiKey, {
            method: "GET",
            url: statusUrl,
        });
        const status = (await polled.json()) as FalQueueStatusResponse;
        if (status.status === "COMPLETED") {
            return falFetch(apiKey, {
                method: "GET",
                url: responseUrl,
            });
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

    const response = await fetch(args.url, {
        method: args.method,
        headers,
        body: args.body ? JSON.stringify(args.body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(FAL_FETCH_TIMEOUT_MS),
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
