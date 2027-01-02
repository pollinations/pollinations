import { signInApp } from "@shared/auth/api-key-metadata.ts";
import { isLegacyApiKey } from "@shared/billing/internal-automation.ts";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import type { Context } from "hono";
import type { GenerationCacheEnv } from "../middleware/generation-cache.ts";

export type MediaLibraryReceipt = {
    user_id: string;
    app_id: string;
    id: string;
    stored_at: string;
    received_at: number;
    // The model that produced the file, after any fallback, and its MIME type.
    model: string;
    content_type: string;
};

/** Called on the outer caller's read of the actual stored result, including after a shared run. */
export function recordMediaDelivery(
    c: Pick<
        Context<GenerationCacheEnv>,
        "env" | "var" | "req" | "executionCtx"
    >,
    id: string,
    result: Response,
): void {
    const { auth, log } = c.var;
    const storedAt = result.headers.get("X-Media-Stored-At");
    const contentType = (result.headers.get("Content-Type") ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
    if (
        !auth?.user ||
        // Legacy API files belong to anonymous callers, not to the account
        // that serves them, and would otherwise make up most receipts.
        isLegacyApiKey(auth.user.id, auth.apiKey?.id) ||
        !storedAt ||
        c.req.method === "HEAD" ||
        !result.ok ||
        !/^(?:image|video|audio)\//.test(contentType)
    )
        return;

    const receipt: MediaLibraryReceipt = {
        user_id: auth.user.id,
        app_id: signInApp(auth.apiKey) ?? "",
        id,
        stored_at: storedAt,
        received_at: Math.floor(Date.now() / 1000),
        model: result.headers.get("x-model-used") ?? "",
        content_type: contentType,
    };
    c.executionCtx.waitUntil(
        Promise.resolve()
            .then(() => c.env.MEDIA_LIBRARY_RECEIPTS.send(receipt))
            .catch((error) => {
                log.warn("Failed to enqueue a media library receipt: {error}", {
                    error,
                });
            }),
    );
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
    if (result.status !== 200)
        throw new Error(`Media receipt ingestion returned ${result.status}`);
    const { successful_rows, quarantined_rows } = await result.json<{
        successful_rows: number;
        quarantined_rows: number;
    }>();
    if (successful_rows + quarantined_rows !== batch.messages.length) {
        throw new Error(
            "Tinybird did not account for the complete media receipt batch",
        );
    }
    if (quarantined_rows > 0) {
        // Tinybird retains invalid rows in quarantine. Replaying a confirmed
        // batch only duplicates the valid rows.
        console.warn("Tinybird quarantined media library receipts", {
            quarantined_rows,
        });
    }
}
