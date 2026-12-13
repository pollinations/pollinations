import { getLogger } from "@logtape/logtape";
import { HTTPException } from "hono/http-exception";

// The bearer token travels in the Authorization HEADER, never in the URL or any
// logged field — keep it that way so logs are always safe to emit.
const log = getLogger(["enter", "tinybird"]);
const TINYBIRD_READ_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_BYTES = 4096;

async function readBoundedErrorText(
    response: Response,
    maxBytes: number,
): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let total = 0;
    let streamDone = false;
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done || !value) {
                streamDone = true;
                break;
            }
            const remaining = maxBytes - total;
            if (value.byteLength > remaining) {
                chunks.push(value.subarray(0, remaining));
                total = maxBytes;
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
        if (!streamDone) {
            await reader.cancel();
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
}

/**
 * Thrown when Tinybird returns 429 (rate limit / vCPU budget exceeded). This is
 * transient, so read-only usage endpoints should degrade gracefully rather than
 * surface it as a 5xx with the raw upstream message.
 */
export class TinybirdRateLimitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TinybirdRateLimitError";
    }
}

export async function fetchTinybirdRows<T>(
    origin: string,
    path: string,
    token: string,
    params: Record<string, string | undefined>,
): Promise<T[]> {
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") {
            url.searchParams.set(key, value);
        }
    }

    // Log the request (pipe + params + host) BEFORE the call. The URL is safe to
    // log: the token is in the Authorization header, not the query string.
    const startedAt = Date.now();
    // debug level: fetchTinybirdRows is shared by high-traffic usage/earnings
    // endpoints too, so keep the per-call request/response lines off the default
    // info stream (errors below stay at error). Callers that need per-quest
    // visibility log their own info lines.
    log.debug("TINYBIRD_REQUEST: pipe={pipe} host={host} params={params}", {
        pipe: path,
        host: url.host,
        params: Object.fromEntries(url.searchParams.entries()),
    });

    const response = await fetch(url.toString(), {
        headers: {
            Authorization: `Bearer ${token}`,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(TINYBIRD_READ_TIMEOUT_MS),
    });
    const durationMs = Date.now() - startedAt;

    if (!response.ok) {
        const errorText = await readBoundedErrorText(
            response,
            MAX_ERROR_BODY_BYTES,
        );
        const message = `Tinybird error: ${response.status} ${errorText || "(empty response)"}`;
        log.error(
            "TINYBIRD_ERROR: pipe={pipe} status={status} durationMs={durationMs} requestId={requestId} params={params} body={body}",
            {
                pipe: path,
                status: response.status,
                durationMs,
                requestId: response.headers.get("x-request-id"),
                params: Object.fromEntries(url.searchParams.entries()),
                // Truncate the upstream body so a verbose error page can't flood logs.
                body: (errorText || "(empty response)").slice(0, 500),
            },
        );
        if (response.status === 429) {
            throw new TinybirdRateLimitError(message);
        }
        if (response.status === 408 || response.status === 504) {
            throw new HTTPException(504, {
                message: "Analytics query timed out. Please try again.",
                cause: new Error(message),
            });
        }
        throw new Error(message);
    }

    const body = (await response.json()) as { data: T[] };
    const rows = body.data;
    // Log the row count the PIPE returned (before any caller-side filtering), so
    // "pipe returned N but caller matched 0" is diagnosable from the logs.
    log.debug(
        "TINYBIRD_RESPONSE: pipe={pipe} status={status} durationMs={durationMs} rows={rows}",
        {
            pipe: path,
            status: response.status,
            durationMs,
            rows: rows.length,
        },
    );
    return rows;
}

export function requireTinybirdReadToken(env: CloudflareBindings): string {
    if (!env.TINYBIRD_READ_TOKEN) {
        throw new HTTPException(500, {
            message: "Tinybird read token is not configured",
        });
    }
    return env.TINYBIRD_READ_TOKEN;
}
