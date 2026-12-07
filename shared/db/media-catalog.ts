// Media catalog: queryable metadata for uploads made with a user-owned API
// key. Blobs stay in R2 — these tables only index them. Every such upload
// gets a row so its owner can list and delete it; tags additionally publish
// it to public galleries. Uploads without a user-owned key stay uncataloged
// blobs behind their UUID. The row id is the R2 storage key and the public
// retrieval id. Normal generation receipts live in Tinybird.

import { sql } from "drizzle-orm";
import {
    index,
    integer,
    primaryKey,
    sqliteTable,
    text,
    uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { user } from "./better-auth.ts";

export const mediaItem = sqliteTable(
    "media_item",
    {
        // Per-upload id: also the R2 storage key and the public retrieval id.
        id: text("id").primaryKey(),
        // Server-attested from the verified API key — never from request params.
        ownerUserId: text("owner_user_id").references(() => user.id, {
            onDelete: "cascade",
        }),
        appKeyId: text("app_key_id"),
        contentType: text("content_type").notNull(),
        // The uploader's file name, "" when there was none. NULL until the
        // media worker backfills a row written before this column existed.
        name: text("name"),
        size: integer("size"),
        storedAt: text("stored_at"),
        checkAfter: integer("check_after", { mode: "timestamp" }),
        createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    },
    (table) => [
        index("idx_media_item_check_after")
            .on(table.checkAfter)
            .where(sql`${table.checkAfter} IS NOT NULL`),
        index("idx_media_item_owner_created").on(
            table.ownerUserId,
            table.createdAt,
        ),
        index("idx_media_item_name_pending")
            .on(table.id)
            .where(sql`${table.name} IS NULL`),
        // Listing with an app-issued key filters by app as well.
        index("idx_media_item_owner_app_created").on(
            table.ownerUserId,
            table.appKeyId,
            table.createdAt,
        ),
    ],
);

export const mediaTag = sqliteTable(
    "media_tag",
    {
        itemId: text("item_id")
            .notNull()
            .references(() => mediaItem.id, { onDelete: "cascade" }),
        tag: text("tag").notNull(),
    },
    (table) => [
        uniqueIndex("idx_media_tag_item_tag").on(table.itemId, table.tag),
        // Covering index for gallery lookups: resolve a tag to its item ids
        // without touching the row; ordering comes from media_item.created_at
        // via the join.
        index("idx_media_tag_tag_item").on(table.tag, table.itemId),
    ],
);

// A generated file can be extended independently by each account or app.
// The empty app_id denotes an extension made directly by the owner.
export const mediaExtension = sqliteTable(
    "media_extension",
    {
        ownerUserId: text("owner_user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        appId: text("app_id").notNull(),
        id: text("id").notNull(),
        storedAt: text("stored_at").notNull(),
        receivedAt: integer("received_at").notNull(),
        expiresAt: integer("expires_at").notNull(),
        // Kept for filters after the receipt expires; NULL for files extended
        // before these columns existed.
        model: text("model"),
        contentType: text("content_type"),
    },
    (table) => [
        primaryKey({ columns: [table.ownerUserId, table.appId, table.id] }),
        index("idx_media_extension_expiry").on(table.expiresAt),
    ],
);
