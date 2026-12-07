// Upload catalog and public gallery lookups. File bytes stay in R2.

import { mediaItem, mediaTag } from "@shared/db/media-catalog.ts";
import { encodeCursor } from "@shared/media-library.ts";
import { R2_LIFECYCLE_TTL_MS } from "@shared/r2-storage.ts";

export {
    decodeCursor,
    encodeCursor,
    InvalidCursorError,
} from "@shared/media-library.ts";

import type { SQL } from "drizzle-orm";
import { and, desc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

export type CatalogDb = ReturnType<typeof drizzle>;

export function getDb(d1: D1Database): CatalogDb {
    return drizzle(d1);
}

// Lowercase, trimmed slug: letters/digits, then `_.:-` allowed after the
// first char. Keeps tags URL-safe and consistent for gallery lookups. No
// `+`: query parsers (incl. hono's) decode a literal `+` in `?tag=` as a
// space, so a `+`-tagged gallery would be unreachable without %2B-encoding.
export const TAG_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,127}$/;
// Prose twin of TAG_PATTERN for error messages — keep in sync with the regex.
export const TAG_PATTERN_DESCRIPTION =
    "lowercase letters, digits, and _.:- (not leading), max 128 chars";
export const MAX_TAGS = 8;

/** Thrown by normalizeTags; message is complete and user-facing. */
export class TagError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TagError";
    }
}

/**
 * Normalize and validate a set of raw tag strings. Throws on the first
 * invalid tag (naming it) or if the deduplicated count exceeds MAX_TAGS —
 * no silent drops.
 */
export function normalizeTags(rawTags: string[]): string[] {
    const seen = new Set<string>();
    for (const raw of rawTags) {
        const trimmed = raw.trim();
        if (trimmed === "") continue;
        const tag = trimmed.toLowerCase();
        if (!TAG_PATTERN.test(tag)) {
            // Name the tag as submitted (pre-lowercase) so the error is
            // unambiguous about which input was rejected.
            throw new TagError(
                `Invalid tag: "${trimmed}". Tags must match ${TAG_PATTERN_DESCRIPTION}.`,
            );
        }
        seen.add(tag);
    }
    const tags = [...seen];
    if (tags.length > MAX_TAGS) {
        throw new TagError(`Too many tags: ${tags.length} (max ${MAX_TAGS}).`);
    }
    return tags;
}

export interface InsertUploadParams {
    // The upload's id — also its R2 storage key. Minted by the caller so the
    // same value keys the blob and this row.
    id: string;
    ownerUserId: string;
    appKeyId: string | null;
    contentType: string;
    // Stored file name ("" when none). Markers written before names were
    // cataloged lack it; the backfill fills those rows.
    name?: string;
    size: number;
    storedAt: string;
    // May be empty: tags only decide which public galleries list the upload.
    tags: string[];
}

/**
 * Insert a catalog row for an upload together with its tags. Each upload is
 * its own row (re-uploading the same bytes is a new item). The only id that
 * can already exist is an expired, unpublished custom ID being reused: its
 * stale row is replaced.
 */
export async function insertUploadCatalogItem(
    db: CatalogDb,
    params: InsertUploadParams,
): Promise<void> {
    const createdAt = new Date(params.storedAt);
    const item = {
        ownerUserId: params.ownerUserId,
        appKeyId: params.appKeyId,
        contentType: params.contentType,
        name: params.name ?? null,
        size: params.size,
        storedAt: params.storedAt,
        createdAt,
        checkAfter: params.tags.length
            ? null
            : new Date(createdAt.getTime() + R2_LIFECYCLE_TTL_MS),
    };
    const insertItem = db
        .insert(mediaItem)
        .values({ id: params.id, ...item })
        .onConflictDoUpdate({
            target: mediaItem.id,
            set: item,
            setWhere: sql`${mediaItem.storedAt} IS NULL OR ${mediaItem.storedAt} < ${params.storedAt}`,
        });
    if (!params.id.startsWith("u_") && !params.tags.length) {
        await insertItem;
        return;
    }
    // A replacement may race a deferred publish of an older custom ID.
    // Replace the previous version's tags in the same transaction.
    const clearOldTags = db
        .delete(mediaTag)
        .where(
            and(
                eq(mediaTag.itemId, params.id),
                sql`EXISTS (SELECT 1 FROM ${mediaItem} WHERE ${mediaItem.id} = ${params.id} AND ${mediaItem.storedAt} < ${params.storedAt})`,
            ),
        );
    const publishTags = db
        .insert(mediaTag)
        .select(
            sql`SELECT ${mediaItem.id}, requested.value FROM ${mediaItem}, json_each(${JSON.stringify(params.tags)}) AS requested
            WHERE ${mediaItem.id} = ${params.id} AND ${mediaItem.storedAt} = ${params.storedAt}`,
        )
        .onConflictDoNothing();
    if (params.id.startsWith("u_")) {
        await db.batch(
            params.tags.length
                ? [clearOldTags, insertItem, publishTags]
                : [clearOldTags, insertItem],
        );
    } else {
        await db.batch([insertItem, publishTags]);
    }
}

/**
 * The owner user id and uploading app of a catalog item, or undefined when
 * the id has no catalog row at all (unknown or uncataloged).
 */
export async function catalogItemOwner(
    db: CatalogDb,
    itemId: string,
): Promise<
    | {
          ownerUserId: string | null;
          appKeyId: string | null;
          storedAt: string | null;
          createdAt: Date;
      }
    | undefined
> {
    const [row] = await db
        .select({
            ownerUserId: mediaItem.ownerUserId,
            appKeyId: mediaItem.appKeyId,
            storedAt: mediaItem.storedAt,
            createdAt: mediaItem.createdAt,
        })
        .from(mediaItem)
        .where(eq(mediaItem.id, itemId))
        .limit(1);
    return row;
}

/**
 * Delete a catalog item and its tags. Deleting the R2 blob is the caller's
 * responsibility.
 */
export async function deleteCatalogItem(
    db: CatalogDb,
    itemId: string,
): Promise<void> {
    // Explicit tag delete in the same atomic batch — doesn't depend on the
    // runtime enforcing ON DELETE CASCADE.
    await db.batch([
        db.delete(mediaTag).where(eq(mediaTag.itemId, itemId)),
        db.delete(mediaItem).where(eq(mediaItem.id, itemId)),
    ]);
}

export interface CatalogItem {
    id: string;
    contentType: string;
    size: number | null;
    storedAt: string | null;
    createdAt: Date;
}

// Older catalog rows have second-precision creation times, written after the R2 upload.
export function matchesCatalogUpload(
    storedAt: string,
    catalogVersion: string | null,
    createdAt: Date,
) {
    return catalogVersion !== null
        ? storedAt === catalogVersion
        : Math.floor(Date.parse(storedAt) / 1000) <= createdAt.getTime() / 1000;
}

export interface CatalogPage {
    items: CatalogItem[];
    nextCursor: string | null;
    hasMore: boolean;
}

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

const catalogItemColumns = {
    id: mediaItem.id,
    contentType: mediaItem.contentType,
    size: mediaItem.size,
    storedAt: mediaItem.storedAt,
    createdAt: mediaItem.createdAt,
};

/**
 * List the public gallery for a tag: any item carrying that tag, regardless
 * of owner, newest first by upload time. A tag is what publishes an item,
 * so this needs no auth. Ordering is (createdAt DESC, id DESC) with a keyset
 * cursor over the item table.
 */
export async function listMedia(
    db: CatalogDb,
    params: {
        tag: string;
        limit: number;
        cursor?: { createdAt: Date; id: string };
    },
): Promise<CatalogPage> {
    const conditions: SQL[] = [eq(mediaTag.tag, params.tag)];
    if (params.cursor) {
        conditions.push(beforeCursor(params.cursor));
    }

    const rows = await db
        .select(catalogItemColumns)
        .from(mediaItem)
        .innerJoin(mediaTag, eq(mediaTag.itemId, mediaItem.id))
        .where(and(...conditions))
        .orderBy(desc(mediaItem.createdAt), desc(mediaItem.id))
        .limit(params.limit + 1);

    return paginate(rows, params.limit);
}

/**
 * List one owner's uploads, tagged or not, with the same ordering and cursor
 * as listMedia. idx_media_item_owner_created serves the lookup. A non-null
 * appKeyId narrows the list to what that app uploaded.
 */
export async function listOwnerMedia(
    db: CatalogDb,
    params: {
        ownerUserId: string;
        appKeyId: string | null;
        mediaOnly?: boolean;
        // Matches part of the file name or of a tag, ignoring ASCII case.
        q?: string;
        mediaType?: "image" | "video" | "audio";
        limit: number;
        cursor?: { createdAt: Date; id: string };
    },
): Promise<CatalogPage> {
    const conditions: SQL[] = [eq(mediaItem.ownerUserId, params.ownerUserId)];
    if (params.q) {
        const pattern = `%${params.q.replace(/[\\%_]/g, "\\$&")}%`;
        conditions.push(
            sql`(${mediaItem.name} LIKE ${pattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM ${mediaTag} WHERE ${mediaTag.itemId} = ${mediaItem.id} AND ${mediaTag.tag} LIKE ${pattern} ESCAPE '\\'))`,
        );
    }
    if (params.mediaType)
        conditions.push(
            sql`${mediaItem.contentType} LIKE ${`${params.mediaType}/%`}`,
        );
    if (params.mediaOnly) {
        conditions.push(
            sql`(${mediaItem.contentType} LIKE 'image/%' OR ${mediaItem.contentType} LIKE 'audio/%' OR ${mediaItem.contentType} LIKE 'video/%' OR ${mediaItem.contentType} = 'application/pdf')`,
        );
    }
    if (params.appKeyId !== null) {
        conditions.push(eq(mediaItem.appKeyId, params.appKeyId));
    }
    if (params.cursor) {
        conditions.push(beforeCursor(params.cursor));
    }

    const rows = await db
        .select(catalogItemColumns)
        .from(mediaItem)
        .where(and(...conditions))
        .orderBy(desc(mediaItem.createdAt), desc(mediaItem.id))
        .limit(params.limit + 1);

    return paginate(rows, params.limit);
}

// D1 caps bound parameters at 100 per statement. A full page holds up to
// MAX_LIMIT (100) ids, and some lookups bind values on top of the id list,
// so id-list queries run in chunks that stay well under the cap.
const ID_CHUNK_SIZE = 50;

function chunkIds(itemIds: string[]): string[][] {
    const chunks: string[][] = [];
    for (let i = 0; i < itemIds.length; i += ID_CHUNK_SIZE) {
        chunks.push(itemIds.slice(i, i + ID_CHUNK_SIZE));
    }
    return chunks;
}

/** Fetch tags for a page of item ids, grouped by item id. */
export async function tagsForItems(
    db: CatalogDb,
    itemIds: string[],
): Promise<Map<string, string[]>> {
    const byItem = new Map<string, string[]>();
    for (const ids of chunkIds(itemIds)) {
        const rows = await db
            .select({ itemId: mediaTag.itemId, tag: mediaTag.tag })
            .from(mediaTag)
            .where(inArray(mediaTag.itemId, ids));

        for (const row of rows) {
            const existing = byItem.get(row.itemId);
            if (existing) {
                existing.push(row.tag);
            } else {
                byItem.set(row.itemId, [row.tag]);
            }
        }
    }
    return byItem;
}

function beforeCursor(cursor: { createdAt: Date; id: string }): SQL {
    // Keyset pagination on (createdAt, id) both descending: strictly older
    // rows, or same-instant rows with a strictly smaller id. The redundant
    // `<=` bound lets SQLite seek the createdAt index instead of scanning
    // every newer row on later pages. All branches passed to `or`/`and` are
    // always defined, so the result is never undefined — assert that to keep
    // the caller's condition arrays typed as SQL (not SQL | undefined).
    return sql`${and(
        lte(mediaItem.createdAt, cursor.createdAt),
        or(
            lt(mediaItem.createdAt, cursor.createdAt),
            and(
                eq(mediaItem.createdAt, cursor.createdAt),
                lt(mediaItem.id, cursor.id),
            ),
        ),
    )}`;
}

function paginate(rows: CatalogItem[], limit: number): CatalogPage {
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    const nextCursor =
        hasMore && last ? encodeCursor(last.createdAt, last.id) : null;
    return { items, nextCursor, hasMore };
}
