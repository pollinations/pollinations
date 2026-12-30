import type { Logger } from "@logtape/logtape";
import type { TinybirdEvent } from "./schemas/generation-event.ts";
import { removeUnset } from "./util.ts";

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
    ...args: Parameters<typeof postTinybirdEvent>
): Promise<boolean> {
    return (await postTinybirdEvent(...args))?.ok ?? false;
}

/** The event as the one line Tinybird ingests. */
export function tinybirdEventRow(event: TinybirdEvent): string {
    // Tinybird's historical image columns are UInt32. Fractional usage belongs
    // in Float64 unit columns; never round it or send it to an integer column.
    return JSON.stringify(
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
}

/** Durable senders distinguish a rejected write from a lost reply. */
export async function postTinybirdEvent(
    event: TinybirdEvent,
    tinybirdIngestUrl: string,
    tinybirdIngestToken: string,
    log: Logger,
    signal?: AbortSignal,
): Promise<Response | undefined> {
    try {
        const response = await fetch(tinybirdIngestUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${tinybirdIngestToken}`,
                "Content-Type": "application/x-ndjson",
            },
            body: tinybirdEventRow(event),
            signal,
        });

        if (!response.ok) {
            log.error("Tinybird API error: status={status}", {
                status: response.status,
            });
        }
        return response;
    } catch {
        log.error("Failed to send event to Tinybird");
        return undefined;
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
