import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import type { AuthVariables } from "../middleware/auth.ts";

export type MediaLibraryReceipt = {
    user_id: string;
    app_id: string;
    id: string;
    stored_at: string;
    received_at: number;
};

/** Called on the outer caller's read of the actual stored result, including after a shared run. */
export async function recordMediaDelivery(
    env: CloudflareBindings,
    auth: AuthVariables["auth"] | undefined,
    id: string,
    result: Response,
    method: string,
): Promise<void> {
    const storedAt = result.headers.get("X-Media-Stored-At");
    if (
        !auth?.user ||
        !storedAt ||
        method === "HEAD" ||
        !result.ok ||
        !/^(?:image|video|audio)\//i.test(
            result.headers.get("Content-Type") ?? "",
        )
    )
        return;

    await env.MEDIA_LIBRARY_RECEIPTS.send({
        user_id: auth.user.id,
        app_id: auth.apiKey?.byopClientKeyId ?? "",
        id,
        stored_at: storedAt,
        received_at: Math.floor(Date.now() / 1000),
    });
}

export async function ingestMediaReceipts(
    batch: MessageBatch<MediaLibraryReceipt>,
    env: CloudflareBindings & { MEDIA_TINYBIRD_DEPLOYMENT?: string },
): Promise<void> {
    const url = new URL(
        getTinybirdDatasourceIngestUrl(
            env.TINYBIRD_INGEST_URL,
            "media_library_receipts",
        ),
    );
    url.searchParams.set("wait", "true");
    if (env.MEDIA_TINYBIRD_DEPLOYMENT)
        url.searchParams.set(
            "__tb__min_deployment",
            env.MEDIA_TINYBIRD_DEPLOYMENT,
        );
    const result = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${env.TINYBIRD_INGEST_TOKEN}`,
            "Content-Type": "application/x-ndjson",
        },
        body: batch.messages.map(({ body }) => JSON.stringify(body)).join("\n"),
    });
    if (!result.ok)
        throw new Error(`Media receipt ingestion returned ${result.status}`);
    const { successful_rows, quarantined_rows } = await result.json<{
        successful_rows: number;
        quarantined_rows: number;
    }>();
    if (successful_rows !== batch.messages.length || quarantined_rows !== 0) {
        throw new Error(
            "Tinybird did not persist the complete media receipt batch",
        );
    }
}
