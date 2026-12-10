import { R2_LIFECYCLE_TTL_MS } from "@shared/r2-storage.ts";
import {
    getDb,
    type InsertUploadParams,
    insertUploadCatalogItem,
    matchesCatalogUpload,
} from "./catalog.ts";

type CatalogEnv = { DB: D1Database; MEDIA_BUCKET: R2Bucket };
export const PENDING_CATALOG_PREFIX = "_pending_catalog/";

// Repair metadata lives in a non-public namespace. `beforeStore` marks one
// written before its upload's bytes, so the cron finds the file even if the
// upload stops before its library row.
type PendingUpload = InsertUploadParams & { beforeStore?: boolean };

export async function deferUploadRecord(
    env: CatalogEnv,
    params: PendingUpload,
) {
    const key = `${PENDING_CATALOG_PREFIX}${params.storedAt}/${crypto.randomUUID()}`;
    await env.MEDIA_BUCKET.put(key, JSON.stringify(params));
    return key;
}

// Once the upload is recorded, or stored nothing, its marker is only clutter:
// a failed delete must not fail the upload, and the cron removes it later.
export async function dropUploadMarker(env: CatalogEnv, key: string) {
    await env.MEDIA_BUCKET.delete(key).catch((error) =>
        console.error("Leaving upload repair marker", error),
    );
}

export async function recordUpload(
    env: CatalogEnv,
    params: InsertUploadParams,
) {
    try {
        await insertUploadCatalogItem(getDb(env.DB), params);
        return true;
    } catch (error) {
        console.error("Deferring upload catalog write", error);
        await deferUploadRecord(env, params);
        return false;
    }
}

async function retryUploadRecord(env: CatalogEnv, key: string) {
    const marker = await env.MEDIA_BUCKET.get(key);
    if (!marker) return;
    const params = await marker.json<PendingUpload>();
    const object = await env.MEDIA_BUCKET.head(params.id);
    // Its upload may still be storing the bytes.
    if (
        params.beforeStore &&
        !object &&
        Date.now() - Date.parse(params.storedAt) < 3_600_000
    )
        return "waiting";
    // Look up the account and committed version together. D1 may have
    // committed the original request before its response was lost.
    if (object?.customMetadata?.uploadedAt === params.storedAt) {
        const owner = await env.DB.prepare(
            "SELECT media_item.stored_at FROM user LEFT JOIN media_item ON media_item.id = ? WHERE user.id = ?",
        )
            .bind(params.id, params.ownerUserId)
            .first<{ stored_at: string | null }>();
        // The account was deleted before its upload was cataloged.
        if (!owner) await env.MEDIA_BUCKET.delete(params.id);
        else if (owner.stored_at !== params.storedAt) {
            await insertUploadCatalogItem(getDb(env.DB), params);
            // Deletion or replacement may have won while the repair was in
            // flight. Remove only the repaired version; its tags cascade.
            const current = await env.MEDIA_BUCKET.head(params.id);
            if (current?.customMetadata?.uploadedAt !== params.storedAt) {
                await env.DB.prepare(
                    "DELETE FROM media_item WHERE id = ? AND stored_at = ?",
                )
                    .bind(params.id, params.storedAt)
                    .run();
            }
        }
    }
    await env.MEDIA_BUCKET.delete(key);
}

export async function retryUploadRecords(env: CatalogEnv) {
    let failures = 0;
    let cursor: string | undefined;
    // A page full of uploads still storing their bytes gets one more page,
    // so a ready repair behind them is not stuck. At most 100 per run.
    for (let page = 0; page < 2; page++) {
        const pending = await env.MEDIA_BUCKET.list({
            prefix: PENDING_CATALOG_PREFIX,
            limit: 50,
            cursor,
        });
        let waiting = 0;
        for (const { key } of pending.objects) {
            try {
                if ((await retryUploadRecord(env, key)) === "waiting")
                    waiting++;
            } catch {
                // Leave this marker in R2; the other records can still recover.
                failures++;
            }
        }
        if (waiting < 50 || !pending.truncated) break;
        cursor = pending.cursor;
    }
    if (failures)
        throw new Error(`Could not repair ${failures} media catalog records`);
}

export async function pruneExpiredUploads(env: CatalogEnv, now = Date.now()) {
    const candidates = await env.DB.prepare(
        "SELECT id, check_after FROM media_item WHERE check_after <= ? ORDER BY check_after LIMIT 200",
    )
        .bind(Math.floor(now / 1000))
        .all<{ id: string; check_after: number }>();
    // Expiration is controlled by R2. Both GET and Extend may have renewed the blob.
    for (let start = 0; start < candidates.results.length; start += 25) {
        const batch = candidates.results.slice(start, start + 25);
        const statements = await Promise.all(
            batch.map(async ({ id, check_after }) => {
                const object = await env.MEDIA_BUCKET.head(id);
                if (!object) {
                    return env.DB.prepare(
                        "DELETE FROM media_item WHERE id = ? AND check_after = ?",
                    ).bind(id, check_after);
                } else {
                    // Lifecycle deletion can lag. Wait at least another day before checking again.
                    const nextCheck = Math.max(
                        object.uploaded.getTime() + R2_LIFECYCLE_TTL_MS,
                        now + 86_400_000,
                    );
                    return env.DB.prepare(
                        "UPDATE media_item SET check_after = ? WHERE id = ? AND check_after = ?",
                    ).bind(Math.floor(nextCheck / 1000), id, check_after);
                }
            }),
        );
        await env.DB.batch(statements);
    }
}

// Deletes the files of uploads whose account was deleted; a D1 trigger saved
// their IDs before the rows cascaded away. Generated files are never listed
// there: other accounts may have received the same file.
export async function purgeDeletedUploads(env: CatalogEnv) {
    // D1 binds at most 100 values per statement.
    const { results } = await env.DB.prepare(
        "SELECT id, EXISTS (SELECT 1 FROM media_item WHERE media_item.id = media_deleted_upload.id) AS live FROM media_deleted_upload LIMIT 100",
    ).all<{ id: string; live: number }>();
    if (!results.length) return;
    // A custom ID may already belong to another account's new upload.
    const files = results.filter((row) => !row.live).map((row) => row.id);
    if (files.length) await env.MEDIA_BUCKET.delete(files);
    const ids = results.map((row) => row.id);
    await env.DB.prepare(
        `DELETE FROM media_deleted_upload WHERE id IN (${ids.map(() => "?").join(",")})`,
    )
        .bind(...ids)
        .run();
}

// One-off: copy names of uploads cataloged before the name column existed
// from R2, so search finds them. Remove once no row has a NULL name.
export async function backfillUploadNames(env: CatalogEnv) {
    const rows = await env.DB.prepare(
        "SELECT id, stored_at, created_at FROM media_item WHERE name IS NULL LIMIT 100",
    ).all<{ id: string; stored_at: string | null; created_at: number }>();
    for (let start = 0; start < rows.results.length; start += 25) {
        const batch = rows.results.slice(start, start + 25);
        const statements = await Promise.all(
            batch.map(async (row) => {
                const object = await env.MEDIA_BUCKET.head(row.id);
                const storedAt = object?.customMetadata?.uploadedAt;
                // A reused custom ID may hold a newer file than this row.
                // Rows without their file get "" and leave the queue.
                const name =
                    storedAt &&
                    matchesCatalogUpload(
                        storedAt,
                        row.stored_at,
                        new Date(row.created_at * 1000),
                    )
                        ? (object.customMetadata?.originalName ?? "")
                        : "";
                return env.DB.prepare(
                    "UPDATE media_item SET name = ? WHERE id = ? AND name IS NULL",
                ).bind(name, row.id);
            }),
        );
        await env.DB.batch(statements);
    }
}
