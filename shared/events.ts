import type { Logger } from "@logtape/logtape";
import { readResponseText } from "./response-bytes.ts";
import type { TinybirdEvent } from "./schemas/generation-event.ts";
import { removeUnset } from "./util.ts";

// Mirrors the sendErrorEventToTinybird deadline. sendToTinybird is awaited by
// realtime session settlement (routes/realtime.ts), so a stalled ingest fetch
// would block settlement; everywhere else it runs in waitUntil and a hang
// drops the event and pins the worker.
const TINYBIRD_INGEST_TIMEOUT_MS = 5000;
// The error body read back for logging is bounded: the ingest endpoint is
// env-configured, but a hostile/misbehaving endpoint must not be able to OOM
// the worker through the error path.
const MAX_TINYBIRD_ERROR_BODY_BYTES = 16 * 1024;

export type TinybirdErrorEvent = {
    timestamp: string;
    kind: "server_error";
    severity: "error" | "warning";
    request_id?: string;
    environment?: string;
    route_path?: string;
    method?: string;
    status: number;
    duration_ms?: number;
    error_code?: string;
    error_class?: string;
    message?: string;
    upstream_host?: string;
    upstream_status?: number;
    edge_colo?: string;
    model_requested?: string;
    resolved_model_requested?: string;
    user_id?: string;
    user_tier?: string;
    api_key_id?: string;
};

export async function sendToTinybird(
    event: TinybirdEvent,
    tinybirdIngestUrl: string,
    tinybirdIngestToken: string,
    log: Logger,
): Promise<void> {
    // Tinybird's historical image columns are UInt32. Fractional usage belongs
    // in Float64 unit columns; never round it or send it to an integer column.
    const body = JSON.stringify(
        removeUnset({
            ...event,
            usagePromptImageUnits: event.tokenCountPromptImage,
            usageCompletionImageUnits: event.tokenCountCompletionImage,
            tokenCountPromptImage: Number.isInteger(event.tokenCountPromptImage)
                ? event.tokenCountPromptImage
                : undefined,
            tokenCountCompletionImage: Number.isInteger(
                event.tokenCountCompletionImage,
            )
                ? event.tokenCountCompletionImage
                : undefined,
        }),
    );

    try {
        const response = await fetch(tinybirdIngestUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${tinybirdIngestToken}`,
                "Content-Type": "application/x-ndjson",
            },
            body,
            // Workers fetch supports only "follow"/"manual"; "error" throws.
            // "manual" returns the opaque 3xx response, which lands in the
            // !ok branch below and is logged — a redirect on the env-
            // configured ingest URL must never be followed silently.
            redirect: "manual",
            signal: AbortSignal.timeout(TINYBIRD_INGEST_TIMEOUT_MS),
        });

        if (!response.ok) {
            log.error("Tinybird API error: status={status}", {
                status: response.status,
                error: await readResponseText(
                    response,
                    MAX_TINYBIRD_ERROR_BODY_BYTES,
                    (total) =>
                        new Error(
                            `Tinybird error body exceeded ${total} bytes`,
                        ),
                ).catch(() => "(unreadable error body)"),
            });
        } else {
            // Drain/cancel the unused success body so the socket is released
            // instead of pinning the request slot.
            response.body?.cancel().catch(() => {});
        }
    } catch {
        log.error("Failed to send event to Tinybird");
    }
}

export async function sendErrorEventToTinybird(
    event: TinybirdErrorEvent,
    tinybirdIngestUrl: string,
    tinybirdIngestToken: string,
    log: Logger,
): Promise<void> {
    const body = JSON.stringify(removeUnset(event));

    try {
        const response = await fetch(tinybirdIngestUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${tinybirdIngestToken}`,
                "Content-Type": "application/x-ndjson",
            },
            body,
            signal: AbortSignal.timeout(5000),
        });

        if (!response.ok) {
            log.warn("Tinybird error event ingest failed: status={status}", {
                status: response.status,
            });
        }
    } catch {
        log.warn("Tinybird error event ingest failed");
    }
}

export function getTinybirdDatasourceIngestUrl(
    referenceIngestUrl: string,
    datasourceName: string,
): string {
    const url = new URL(referenceIngestUrl);
    url.searchParams.set("name", datasourceName);
    return url.toString();
}
