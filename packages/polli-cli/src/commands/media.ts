import chalk from "chalk";
import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { MEDIA_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

export interface MediaItem {
    id: string;
    url: string;
    contentType: string;
    size: number | null;
    tags: string[];
    createdAt: string;
    source: "uploaded" | "generated";
    canDelete: boolean;
    name: string | null;
    model: string | null;
    storedAt: string;
    expiresAt: string;
}

interface MediaListResponse {
    items: MediaItem[];
    nextCursor: string | null;
    hasMore: boolean;
}

const formatSize = (bytes: number | null) => {
    if (bytes === null) return "-";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const mediaFetch = async (
    path: string,
    key: string,
    init: RequestInit = {},
): Promise<Response> => {
    const res = await fetch(`${MEDIA_URL}${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${key}`,
            ...init.headers,
        },
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        fail(`${res.status} ${res.statusText}: ${text}`);
    }
    return res;
};

const listAllMedia = async (
    key: string,
    limit?: number,
): Promise<MediaItem[]> => {
    const items: MediaItem[] = [];
    let cursor: string | null = null;

    do {
        const params = new URLSearchParams();
        if (limit !== undefined) {
            params.set("limit", String(limit - items.length));
        }
        if (cursor) {
            params.set("cursor", cursor);
        }
        const query = params.toString();
        const res = await mediaFetch(
            `/media/mine${query ? `?${query}` : ""}`,
            key,
        );
        const page = (await res.json()) as MediaListResponse;
        if (Array.isArray(page.items)) {
            items.push(...page.items);
        }
        cursor = page.hasMore ? page.nextCursor : null;
    } while (cursor && (limit === undefined || items.length < limit));

    return limit !== undefined ? items.slice(0, limit) : items;
};

const findMediaItem = async (key: string, id: string): Promise<MediaItem> => {
    const items = await listAllMedia(key);
    const item = items.find((entry) => entry.id === id);
    if (!item) {
        fail(`Media ${id} not found in your media`);
    }
    return item;
};

const list = new Command("list")
    .description("List your uploaded and generated media")
    .option("--limit <n>", "Maximum number of items to return")
    .action(async (opts: { limit?: string }) => {
        let limit: number | undefined;
        if (opts.limit !== undefined) {
            limit = Number(opts.limit);
            if (!Number.isInteger(limit) || limit < 1) {
                fail("--limit must be a positive whole number");
            }
        }

        const key = requireKey();
        const items = await listAllMedia(key, limit);

        if (getOutputMode() === "json") {
            printResult(items);
            return;
        }

        if (items.length === 0) {
            printInfo("No media found.");
            return;
        }

        const rows = items.map((item) => ({
            id: chalk.dim(item.id),
            name: item.name ?? "-",
            source: item.source,
            size: formatSize(item.size),
            expires: item.expiresAt?.slice(0, 10) ?? "-",
        }));
        printTable(rows, ["id", "name", "source", "size", "expires"]);
    });

const extend = new Command("extend")
    .description("Extend the expiry of a media item with 15 days or less left")
    .argument("<id>", "Media ID (see `polli media list`)")
    .action(async (id: string) => {
        const key = requireKey();
        const item = await findMediaItem(key, id);

        const res = await mediaFetch(
            `/media/${encodeURIComponent(id)}/extend`,
            key,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ storedAt: item.storedAt }),
            },
        );
        const data = (await res.json()) as { expiresAt: string };

        // The server answers 200 with the current expiry when the file still
        // has more than 15 days left, so only claim success when it moved.
        if (Date.parse(data.expiresAt) === Date.parse(item.expiresAt)) {
            printInfo(
                `Media ${id} already has more than 15 days left — expiry unchanged (${item.expiresAt.slice(0, 10)}).`,
            );
        } else {
            printSuccess(`Media ${id} extended.`);
        }
        printResult({ id, expiresAt: data.expiresAt });
    });

const del = new Command("delete")
    .description(
        "Delete an uploaded file, or remove a generated file from your list",
    )
    .argument("<id>", "Media ID (see `polli media list`)")
    .action(async (id: string) => {
        const key = requireKey();
        const item = await findMediaItem(key, id);
        const isGenerated = item.source === "generated" || !item.canDelete;
        const path = isGenerated
            ? `/media/mine/${encodeURIComponent(id)}`
            : `/media/${encodeURIComponent(id)}`;

        await mediaFetch(path, key, { method: "DELETE" });

        if (isGenerated) {
            printSuccess(`Media ${id} removed from your list.`);
        } else {
            printSuccess(`Media ${id} deleted.`);
        }
        if (getOutputMode() === "json") {
            printResult({ id, deleted: !isGenerated, removed: isGenerated });
        }
    });

export const mediaCommand = new Command("media")
    .description("Manage uploaded and generated media (list, extend, delete)")
    .addCommand(list)
    .addCommand(extend)
    .addCommand(del);
