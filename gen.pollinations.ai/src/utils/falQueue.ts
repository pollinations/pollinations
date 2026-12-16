import { UpstreamError } from "@shared/error.ts";
import { sleep } from "../image/util.ts";
import { fetchUpstream } from "../image/utils/fetchUpstream.ts";

const DEFAULT_POLL_MS = 3_000;
const READ_RETRIES = 2;

export interface FalQueueSubmission {
    status_url?: string;
    response_url?: string;
}

export interface FalQueueStatus {
    status?: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
    error?: string;
}

export async function readFalQueueJson<T>(
    response: Response,
    message: string,
): Promise<T> {
    try {
        return (await response.json()) as T;
    } catch {
        throw UpstreamError.fromProvider(502, { message });
    }
}

/** Milliseconds left before a job deadline; throws 504 once it passes. */
export function falQueueRemainingMs(deadline: number, label: string): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        throw UpstreamError.fromProvider(504, {
            message: `${label} generation timed out`,
        });
    }
    return remaining;
}

function deadlineSignal(deadline: number | undefined, label: string) {
    return deadline === undefined
        ? undefined
        : AbortSignal.timeout(falQueueRemainingMs(deadline, label));
}

function pollDelay(
    deadline: number | undefined,
    label: string,
    pollMs: number,
) {
    return deadline === undefined
        ? pollMs
        : Math.min(pollMs, falQueueRemainingMs(deadline, label));
}

/**
 * Retry a queue read (status, result or download); never the paid submission.
 * fal keeps running and billing a job after a polling connection drops, so a
 * retried POST could charge twice.
 */
export async function fetchFalQueueRead(
    url: string,
    options: Parameters<typeof fetchUpstream>[1],
): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fetchUpstream(url, options);
        } catch (error) {
            if (
                !(error instanceof UpstreamError) ||
                error.status < 500 ||
                attempt >= READ_RETRIES
            )
                throw error;
            await sleep(DEFAULT_POLL_MS);
        }
    }
}

export type FalQueueJobOptions = {
    endpoint: string;
    body: Record<string, unknown>;
    headers: Record<string, string>;
    label: string;
    pollMs?: number;
    initialDelayMs?: number;
    deadline?: number;
    retryReads?: boolean;
};

/**
 * Submit one paid fal queue job, poll its status_url until COMPLETED, and
 * return the response_url response. Only reads are retried.
 */
export async function runFalQueueJob({
    endpoint,
    body,
    headers,
    label,
    pollMs = DEFAULT_POLL_MS,
    initialDelayMs = 0,
    deadline,
    retryReads = false,
}: FalQueueJobOptions): Promise<Response> {
    const signal = deadlineSignal(deadline, label);
    const read = (url: string, errorLabel: string) => {
        const options = {
            headers,
            ...(signal ? { signal } : {}),
            errorLabel,
        };
        return retryReads
            ? fetchFalQueueRead(url, options)
            : fetchUpstream(url, options);
    };

    const submissionResponse = await fetchUpstream(endpoint, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
        errorLabel: `${label} submission failed`,
    });
    const submission = await readFalQueueJson<FalQueueSubmission>(
        submissionResponse,
        `${label} returned an invalid submission`,
    );
    if (!submission.status_url || !submission.response_url) {
        throw UpstreamError.fromProvider(502, {
            message: `${label} returned an invalid submission`,
        });
    }

    if (initialDelayMs > 0) {
        await sleep(pollDelay(deadline, label, initialDelayMs));
    }

    while (true) {
        const statusResponse = await read(
            submission.status_url,
            `${label} status check failed`,
        );
        const status = await readFalQueueJson<FalQueueStatus>(
            statusResponse,
            `${label} returned an invalid status`,
        );
        if (status.status === "COMPLETED") break;
        if (status.status === "FAILED") {
            throw UpstreamError.fromProvider(502, {
                message: status.error || `${label} generation failed`,
            });
        }
        if (status.status !== "IN_QUEUE" && status.status !== "IN_PROGRESS") {
            throw UpstreamError.fromProvider(502, {
                message: `${label} returned an invalid status`,
            });
        }
        await sleep(pollDelay(deadline, label, pollMs));
    }

    return read(submission.response_url, `${label} result fetch failed`);
}
