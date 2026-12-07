import type { Context } from "hono";

export const MEDIA_LIBRARY_PAGE_SIZE = 25;

export const MEDIA_LIBRARY_RATE_LIMIT_MESSAGE =
    "Too many media library requests. Try again in a minute.";

export function mediaLibraryRateLimited(c: Context) {
    return c.json({ error: MEDIA_LIBRARY_RATE_LIMIT_MESSAGE }, 429, {
        "Retry-After": "60",
        "Cache-Control": "private, no-store",
    });
}

export interface MediaLibraryItem {
    id: string;
    url: string;
    source: "uploaded" | "generated";
    createdAt: string;
    contentType: string;
    size: number | null;
    // The uploaded file's name; null for generated files and unnamed uploads.
    name: string | null;
    tags: string[];
    // The model that generated the file; null for uploads.
    model: string | null;
    canDelete: boolean;
    storedAt: string;
    expiresAt: string;
}

export const MEDIA_TYPES = ["image", "video", "audio"] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

/** A provider route such as "flux.1-schnell:deepinfra" counts as its model. */
export function baseModel(model: string): string {
    return model.replace(/:[^/]*$/, "");
}

export interface MediaLibraryPage {
    items: MediaLibraryItem[];
    nextCursor: string | null;
    hasMore: boolean;
}

/** base64url(JSON [createdAtEpochSeconds, id]) keyset cursor. */
export function encodeCursor(createdAt: Date, id: string): string {
    const json = JSON.stringify([Math.floor(createdAt.getTime() / 1000), id]);
    return btoa(json)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

export class InvalidCursorError extends Error {
    constructor() {
        super("Invalid cursor");
        this.name = "InvalidCursorError";
    }
}

export function decodeCursor(cursor: string): {
    createdAt: Date;
    id: string;
} {
    try {
        const padded = cursor
            .replace(/-/g, "+")
            .replace(/_/g, "/")
            .padEnd(Math.ceil(cursor.length / 4) * 4, "=");
        const [epochSeconds, id] = JSON.parse(atob(padded)) as [number, string];
        if (
            typeof epochSeconds !== "number" ||
            !Number.isSafeInteger(epochSeconds) ||
            epochSeconds < 0 ||
            !Number.isFinite(new Date(epochSeconds * 1000).getTime()) ||
            typeof id !== "string" ||
            id === ""
        ) {
            throw new Error("malformed cursor payload");
        }
        return { createdAt: new Date(epochSeconds * 1000), id };
    } catch {
        throw new InvalidCursorError();
    }
}
