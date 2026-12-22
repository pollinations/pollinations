import { WorkerEntrypoint } from "cloudflare:workers";
import { type D1Env, rpcCaller, withD1Calls } from "@shared/d1-calls.ts";
import { mediaExtension } from "@shared/db/media-catalog.ts";
import {
    MEDIA_LIBRARY_PAGE_SIZE,
    type MediaLibraryPage,
    type MediaType,
} from "@shared/media-library.ts";
import {
    DEFAULT_R2_TTL_REFRESH_AGE_MS,
    matchR2UploadTime,
    R2_LIFECYCLE_TTL_MS,
} from "@shared/r2-storage.ts";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import {
    catalogItemOwner,
    decodeCursor,
    deleteCatalogItem,
    encodeCursor,
    getDb,
    listOwnerMedia,
    matchesCatalogUpload,
    tagsForItems,
} from "./catalog.ts";

import { mediaUrl } from "./media-upload.ts";

export type ListOptions = {
    limit: number;
    cursor?: string;
    // Searches upload names and tags, and the model of generated files.
    q?: string;
    source?: "uploaded" | "generated";
    type?: MediaType;
};
type Receipt = { id: string; received_at: number; stored_at: string };
export type LibraryEnv = {
    MEDIA_ORIGIN?: string;
    PRIVATE_LIBRARY_RATE_LIMITER: RateLimit;
    DB: D1Database;
    MEDIA_BUCKET: R2Bucket;
    LIBRARY_RECEIPTS: {
        list: (
            userId: string,
            appId: string | null,
            options: {
                limit: number;
                id?: string;
                ids?: string[];
                before_time?: number;
                before_id?: string;
                model?: string;
                media_type?: string;
            },
        ) => Promise<Receipt[]>;
        removals: (
            userId: string,
            appId: string | null,
            ids: string[],
        ) => Promise<{ id: string; removed_at: number }[]>;
        remove: (userId: string, appId: string | null, id: string) => unknown;
    };
};

function extensionScope(userId: string, appId: string | null) {
    return and(
        eq(mediaExtension.ownerUserId, userId),
        appId === null ? undefined : eq(mediaExtension.appId, appId),
        gt(mediaExtension.expiresAt, Date.now()),
    );
}

type Candidate = {
    id: string;
    time: number;
    source: "uploaded" | "generated";
};

function order(a: Candidate, b: Candidate) {
    return b.time - a.time || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export async function listLibrary(
    env: LibraryEnv,
    userId: string,
    appId: string | null,
    options: ListOptions,
): Promise<MediaLibraryPage | 429> {
    if (
        !(await env.PRIVATE_LIBRARY_RATE_LIMITER.limit({ key: userId })).success
    )
        return 429;
    const limit = Math.min(MEDIA_LIBRARY_PAGE_SIZE, Math.max(1, options.limit));
    const cursor = options.cursor ? decodeCursor(options.cursor) : undefined;
    const before = cursor && cursor.createdAt.getTime() / 1000;
    const db = getDb(env.DB);
    const received = sql<number>`max(${mediaExtension.receivedAt})`;
    const withUploads = options.source !== "generated";
    const withGenerated =
        options.source !== "uploaded" && options.type !== "other";
    const [uploads, recent, extended] = await Promise.all([
        withUploads
            ? listOwnerMedia(db, {
                  ownerUserId: userId,
                  appKeyId: appId,
                  cursor,
                  limit,
                  q: options.q,
                  mediaType: options.type,
              })
            : { items: [], hasMore: false, nextCursor: null },
        withGenerated
            ? env.LIBRARY_RECEIPTS.list(userId, appId, {
                  limit: limit + 1,
                  ...(cursor && { before_time: before, before_id: cursor.id }),
                  model: options.q,
                  media_type: options.type,
              })
            : [],
        withGenerated
            ? db
                  .select({
                      id: mediaExtension.id,
                      stored_at: mediaExtension.storedAt,
                      received_at: received,
                      expires: sql<number>`max(${mediaExtension.expiresAt})`,
                  })
                  .from(mediaExtension)
                  .where(extensionScope(userId, appId))
                  .groupBy(mediaExtension.id, mediaExtension.storedAt)
                  .having(
                      cursor
                          ? sql`(${received}, ${mediaExtension.id}) < (${before}, ${cursor.id})`
                          : undefined,
                  )
                  .orderBy(sql`${received} DESC, ${mediaExtension.id} DESC`)
                  .limit(limit + 1)
            : [],
    ]);

    const candidates: Candidate[] = [
        ...uploads.items.map((row) => ({
            id: row.id,
            time: row.createdAt.getTime() / 1000,
            source: "uploaded" as const,
        })),
        ...extended.map((row) => ({
            id: row.id,
            time: row.received_at,
            source: "generated" as const,
        })),
        ...recent.map((row) => ({
            id: row.id,
            time: row.received_at,
            source: "generated" as const,
        })),
    ].sort(order);
    // Only scan a bounded page of candidates. Missing objects and old generations
    // can shorten a page, so the cursor follows the last candidate examined.
    const distinct = candidates.filter(
        (row, i) => i === 0 || order(row, candidates[i - 1]) !== 0,
    );
    const scanned = distinct.slice(0, limit);
    const last = scanned.at(-1);
    const hasMore =
        uploads.hasMore ||
        distinct.length > limit ||
        recent.length > limit ||
        extended.length > limit;
    const tags = await tagsForItems(
        db,
        scanned.filter((row) => row.source === "uploaded").map((row) => row.id),
    );

    // A later receipt can move an extended file onto a different page. Resolve
    // both sources for this bounded set of IDs before applying the cursor.
    const generatedIds = scanned
        .filter((row) => row.source === "generated")
        .map((row) => row.id);
    const missingRecent = [...new Set(extended.map((r) => r.id))].filter(
        (id) => generatedIds.includes(id) && !recent.some((r) => r.id === id),
    );
    const extraReceipts = missingRecent.length
        ? await env.LIBRARY_RECEIPTS.list(userId, appId, {
              ids: missingRecent,
              limit: missingRecent.length,
          })
        : [];
    const associations = new Map<string, { time: number; expires: number }>();
    function remember(row: Receipt, expires: number) {
        const key = `${row.id}/${row.stored_at}`;
        const previous = associations.get(key);
        associations.set(key, {
            time: Math.max(previous?.time ?? 0, row.received_at),
            expires: Math.max(previous?.expires ?? 0, expires),
        });
    }
    for (const row of [...recent, ...extraReceipts])
        remember(row, row.received_at * 1000 + R2_LIFECYCLE_TTL_MS);
    for (const row of extended) remember(row, row.expires);
    if (generatedIds.length) {
        const saved = await db
            .select({
                id: mediaExtension.id,
                stored_at: mediaExtension.storedAt,
                received_at: mediaExtension.receivedAt,
                expires: mediaExtension.expiresAt,
            })
            .from(mediaExtension)
            .where(
                and(
                    extensionScope(userId, appId),
                    inArray(mediaExtension.id, generatedIds),
                ),
            );
        for (const row of saved) remember(row, row.expires);
    }
    // Tinybird already hides removed receipts. An Extend row outlives its
    // receipt, so check it against the removals too: one made from a
    // delivery before the removal stays hidden.
    const extendedIds = [
        ...new Set(
            extended
                .map((row) => row.id)
                .filter((id) => generatedIds.includes(id)),
        ),
    ];
    const removedAt = new Map(
        (extendedIds.length
            ? await env.LIBRARY_RECEIPTS.removals(userId, appId, extendedIds)
            : []
        ).map((row) => [row.id, row.removed_at]),
    );
    const items = await Promise.all(
        scanned.map(async (row) => {
            const object = await env.MEDIA_BUCKET.head(row.id);
            const storedAt = object?.customMetadata?.uploadedAt;
            if (!object || !storedAt) return null;
            if (row.source === "uploaded" && row.id.startsWith("u_")) {
                const catalog = uploads.items.find(
                    (item) => item.id === row.id,
                );
                if (
                    !catalog ||
                    !matchesCatalogUpload(
                        storedAt,
                        catalog.storedAt,
                        catalog.createdAt,
                    )
                )
                    return null;
            }
            let expires = object.uploaded.getTime() + R2_LIFECYCLE_TTL_MS;
            const model =
                row.source === "generated"
                    ? object.customMetadata?.["header_x-model-used"] || null
                    : null;
            const contentType =
                object.httpMetadata?.contentType ?? "application/octet-stream";
            if (row.source === "generated") {
                if (object.customMetadata?.keyType !== "generation")
                    return null;
                // Extended files are filtered here, from the stored file.
                if (
                    (options.q &&
                        !model
                            ?.toLowerCase()
                            .includes(options.q.toLowerCase())) ||
                    (options.type &&
                        !contentType.startsWith(`${options.type}/`))
                )
                    return null;
                const current = associations.get(`${row.id}/${storedAt}`);
                if (!current || row.time !== current.time) return null;
                if (row.time <= (removedAt.get(row.id) ?? 0)) return null;
                expires = Math.min(expires, current.expires);
            }
            if (expires <= Date.now()) return null;
            return {
                id: row.id,
                source: row.source,
                url: mediaUrl(row.id, env.MEDIA_ORIGIN),
                contentType,
                size: object.size,
                name:
                    row.source === "uploaded"
                        ? object.customMetadata?.originalName || null
                        : null,
                tags: tags.get(row.id) ?? [],
                model,
                // The list is already scoped to this caller's own uploads,
                // and DELETE accepts every one of them.
                canDelete: row.source === "uploaded",
                storedAt,
                createdAt: new Date(row.time * 1000).toISOString(),
                expiresAt: new Date(expires).toISOString(),
            };
        }),
    );
    return {
        items: items.filter((item) => item !== null),
        hasMore: hasMore && !!last,
        nextCursor:
            hasMore && last
                ? encodeCursor(new Date(last.time * 1000), last.id)
                : null,
    };
}

// On a retry after R2 succeeded and D1 failed, the object is already young.
// Confirm its actual expiry and finish the association without rewriting again.
export async function extendLibrary(
    env: LibraryEnv,
    userId: string,
    appId: string | null,
    id: string,
    storedAt: string,
) {
    if (
        !(await env.PRIVATE_LIBRARY_RATE_LIMITER.limit({ key: userId })).success
    )
        return 429 as const;
    const db = getDb(env.DB);
    // Chat inputs have hex IDs too, but their library row makes them uploads.
    const owner = await catalogItemOwner(db, id);
    const generated = !owner && /^[0-9a-f]{64}$/.test(id);
    let receivedAt: number | undefined;
    if (generated) {
        const [[saved], [removal]] = await Promise.all([
            db
                .select({ time: mediaExtension.receivedAt })
                .from(mediaExtension)
                .where(
                    and(
                        extensionScope(userId, appId),
                        eq(mediaExtension.id, id),
                        eq(mediaExtension.storedAt, storedAt),
                    ),
                )
                .orderBy(sql`${mediaExtension.receivedAt} DESC`)
                .limit(1),
            env.LIBRARY_RECEIPTS.removals(userId, appId, [id]),
        ]);
        const removedAt = removal?.removed_at ?? 0;
        // A saved delivery from before a removal no longer counts: only a
        // later receipt brings the file back.
        receivedAt =
            saved && saved.time > removedAt
                ? saved.time
                : (
                      await env.LIBRARY_RECEIPTS.list(userId, appId, {
                          id,
                          limit: 1,
                      })
                  ).find((row) => row.id === id && row.stored_at === storedAt)
                      ?.received_at;
        if (receivedAt === undefined || receivedAt <= removedAt) return null;
    } else {
        if (
            owner?.ownerUserId !== userId ||
            (appId !== null && owner.appKeyId !== appId) ||
            (id.startsWith("u_") &&
                !matchesCatalogUpload(
                    storedAt,
                    owner.storedAt,
                    owner.createdAt,
                ))
        )
            return null;
    }

    let current = await env.MEDIA_BUCKET.head(id);
    if (
        !current ||
        current.customMetadata?.uploadedAt !== storedAt ||
        current.uploaded.getTime() + R2_LIFECYCLE_TTL_MS <= Date.now()
    )
        return null;
    if (
        Date.now() - current.uploaded.getTime() >=
        DEFAULT_R2_TTL_REFRESH_AGE_MS
    ) {
        const object = await env.MEDIA_BUCKET.get(id);
        if (!object || object.customMetadata?.uploadedAt !== storedAt)
            return null;
        if (
            Date.now() - object.uploaded.getTime() >=
            DEFAULT_R2_TTL_REFRESH_AGE_MS
        ) {
            // R2ObjectBody carries its known length. A conditional rewrite cannot
            // restore a deleted object or replace a newer generation of this key.
            current = await env.MEDIA_BUCKET.put(id, object.body, {
                onlyIf: matchR2UploadTime(object),
                httpMetadata: object.httpMetadata,
                customMetadata: object.customMetadata,
                storageClass: object.storageClass,
            });
            if (!current) {
                current = await env.MEDIA_BUCKET.head(id);
                if (
                    !current ||
                    current.customMetadata?.uploadedAt !== storedAt ||
                    Date.now() - current.uploaded.getTime() >=
                        DEFAULT_R2_TTL_REFRESH_AGE_MS
                )
                    return null;
            }
        } else {
            await object.body.cancel();
            current = object;
        }
    }

    const expires = current.uploaded.getTime() + R2_LIFECYCLE_TTL_MS;
    if (
        generated &&
        receivedAt !== undefined &&
        Date.now() - Date.parse(storedAt) >= DEFAULT_R2_TTL_REFRESH_AGE_MS
    ) {
        const entry = {
            ownerUserId: userId,
            appId: appId ?? "",
            id,
            storedAt,
            receivedAt,
            expiresAt: expires,
        };
        await db
            .insert(mediaExtension)
            .values(entry)
            .onConflictDoUpdate({
                target: [
                    mediaExtension.ownerUserId,
                    mediaExtension.appId,
                    mediaExtension.id,
                ],
                set: { storedAt, receivedAt, expiresAt: expires },
                setWhere: sql`${mediaExtension.storedAt} < ${storedAt} OR
                (${mediaExtension.storedAt} = ${storedAt} AND ${mediaExtension.expiresAt} <= ${expires})`,
            });
    }
    return { expiresAt: new Date(expires).toISOString() };
}

export async function deleteUpload(
    env: LibraryEnv,
    userId: string,
    appId: string | null,
    id: string,
    storedAt?: string,
) {
    const db = getDb(env.DB);
    // Only cataloged items (user uploads) are deletable: an uncataloged
    // id has no owner record to authorize against, so it answers 404
    // just like an unknown id.
    const item = await catalogItemOwner(db, id);
    if (item === undefined) {
        return { error: "Media item not found", status: 404 } as const;
    }
    if (item.ownerUserId !== userId) {
        return {
            error: "You do not own this media item",
            status: 403,
        } as const;
    }
    // A key an app received through sign-in (BYOP) deletes only what
    // that app uploaded.
    if (appId !== null && item.appKeyId !== appId) {
        return {
            error: "This media item was uploaded by another app",
            status: 403,
        } as const;
    }

    if (id.startsWith("u_") || storedAt) {
        const object = await env.MEDIA_BUCKET.head(id);
        if (
            (storedAt &&
                object &&
                object.customMetadata?.uploadedAt !== storedAt) ||
            (object &&
                !matchesCatalogUpload(
                    object.customMetadata?.uploadedAt ?? "",
                    item.storedAt,
                    item.createdAt,
                ))
        )
            return { error: "Media item not found", status: 404 } as const;
    }

    // Blob first, then catalog rows: if either step fails the item is
    // still cataloged (owner still resolvable), so the DELETE can simply
    // be retried — R2 delete is idempotent. The reverse order would
    // strand an undeletable public blob behind a 404ing retry. In the
    // brief gap a gallery may list an item whose URL already 404s.
    await env.MEDIA_BUCKET.delete(id);
    await deleteCatalogItem(db, id);

    return { deleted: true, id } as const;
}

// Generated files are shared by everyone who made the same request, so the
// owner of a library can only hide one. A dashboard removal (appId null)
// hides it in every app; an app's removal only in that app. A later
// delivery shows it again.
export async function removeFromLibrary(
    env: LibraryEnv,
    userId: string,
    appId: string | null,
    id: string,
) {
    if (
        !(await env.PRIVATE_LIBRARY_RATE_LIMITER.limit({ key: userId })).success
    )
        return 429 as const;
    const db = getDb(env.DB);
    const [received, extended] = await Promise.all([
        env.LIBRARY_RECEIPTS.list(userId, appId, { id, limit: 1 }),
        db
            .select({ time: mediaExtension.receivedAt })
            .from(mediaExtension)
            .where(
                and(extensionScope(userId, appId), eq(mediaExtension.id, id)),
            ),
    ]);
    if (!received.some((row) => row.id === id)) {
        const [removal] = await env.LIBRARY_RECEIPTS.removals(userId, appId, [
            id,
        ]);
        const removedAt = removal?.removed_at ?? 0;
        const latest = Math.max(0, ...extended.map((row) => row.time));
        // No visible receipt remains and no Extend row is newer than the
        // last removal: the file is already hidden, so a retry adds no
        // record. Uploads are deleted instead; their IDs have no receipts
        // and no removal, so they still answer not found.
        if (latest <= removedAt)
            return removedAt > 0 ? ({ removed: true, id } as const) : null;
    }
    // Extend rows stay: another app's row can keep the file in the
    // dashboard. Listing hides rows from deliveries before the removal.
    await env.LIBRARY_RECEIPTS.remove(userId, appId, id);
    return { removed: true, id } as const;
}

// Gen calls these over RPC; each call is recorded like a request.
export class MediaLibrary extends WorkerEntrypoint<LibraryEnv & D1Env> {
    listLibrary(userId: string, appId: string | null, options: ListOptions) {
        return this.recorded("listLibrary", () =>
            listLibrary(this.env, userId, appId, options),
        );
    }

    deleteUpload(userId: string, id: string, storedAt: string) {
        return this.recorded("deleteUpload", () =>
            deleteUpload(this.env, userId, null, id, storedAt),
        );
    }

    extendLibrary(
        userId: string,
        appId: string | null,
        id: string,
        storedAt: string,
    ) {
        return this.recorded("extendLibrary", () =>
            extendLibrary(this.env, userId, appId, id, storedAt),
        );
    }

    removeFromLibrary(userId: string, id: string) {
        return this.recorded("removeFromLibrary", () =>
            removeFromLibrary(this.env, userId, null, id),
        );
    }

    private recorded<T>(method: string, run: () => T): T {
        return withD1Calls(
            "media",
            this.env,
            this.ctx,
            rpcCaller(`MediaLibrary.${method}`),
            run,
        );
    }
}
