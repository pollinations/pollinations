import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { MEDIA_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printMeta,
    printTable,
} from "../lib/output.js";

export interface MediaLibraryItem {
    id: string;
    source: "uploaded" | "generated";
    url: string;
    contentType: string;
    size: number;
    name: string | null;
    tags: string[];
    model: string | null;
    canDelete: boolean;
    storedAt: string;
    createdAt: string;
    expiresAt: string;
}

export interface MediaLibraryPage {
    items: MediaLibraryItem[];
    hasMore: boolean;
    nextCursor: string | null;
}

const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatDate = (iso: string): string => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toISOString().slice(0, 10);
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

const findItemStoredAt = async (
    key: string,
    id: string,
): Promise<string | null> => {
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
        const params = new URLSearchParams({ limit: "100" });
        if (cursor) params.set("cursor", cursor);
        const res = await mediaFetch(`/media/mine?${params.toString()}`, key);
        const page = (await res.json()) as MediaLibraryPage;
        const match = page.items.find((item) => item.id === id);
        if (match) return match.storedAt;
        if (!page.hasMore || !page.nextCursor) return null;
        cursor = page.nextCursor;
    }
    return null;
};

const listAction = async (opts: {
    limit?: string;
    cursor?: string;
    query?: string;
    source?: string;
    type?: string;
}) => {
    const key = requireKey();
    const params = new URLSearchParams();
    if (opts.limit) params.set("limit", opts.limit);
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.query) params.set("q", opts.query);
    if (opts.source) params.set("source", opts.source);
    if (opts.type) params.set("type", opts.type);

    const qs = params.toString();
    const res = await mediaFetch(`/media/mine${qs ? `?${qs}` : ""}`, key);
    const data = (await res.json()) as MediaLibraryPage;

    if (getOutputMode() === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
    }

    if (data.items.length === 0) {
        printInfo("No media files found.");
        return;
    }

    const rows = data.items.map((item) => ({
        id: item.id,
        source: item.source,
        type: item.contentType,
        size: formatBytes(item.size),
        expires: formatDate(item.expiresAt),
        name: item.name ?? item.model ?? "",
    }));
    printTable(rows, ["id", "source", "type", "size", "expires", "name"]);

    if (data.hasMore && data.nextCursor) {
        printMeta({ nextCursor: data.nextCursor });
    }
};

const extendAction = async (id: string, opts: { storedAt?: string }) => {
    const key = requireKey();
    const storedAt = opts.storedAt ?? (await findItemStoredAt(key, id));
    if (!storedAt) {
        fail(
            `Could not find "${id}" in your media library. Pass --stored-at <ISO timestamp> explicitly if you have it.`,
        );
    }

    const res = await mediaFetch(
        `/media/${encodeURIComponent(id)}/extend`,
        key,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ storedAt }),
        },
    );
    const data = (await res.json()) as { expiresAt: string };

    if (getOutputMode() === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
    }

    printMeta({
        id,
        expiresAt: data.expiresAt,
    });
};

const deleteAction = async (id: string, opts: { generated?: boolean }) => {
    const key = requireKey();
    const path = opts.generated
        ? `/media/mine/${encodeURIComponent(id)}`
        : `/media/${encodeURIComponent(id)}`;
    const res = await mediaFetch(path, key, { method: "DELETE" });
    const data = (await res.json()) as {
        id: string;
        deleted?: boolean;
        removed?: boolean;
    };

    if (getOutputMode() === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
        return;
    }

    if (data.removed) {
        printInfo(`Removed generated file ${data.id} from your library.`);
    } else {
        printInfo(`Deleted ${data.id}.`);
    }
};

const removeAction = async (id: string) => {
    return deleteAction(id, { generated: true });
};

export const mediaCommand = new Command("media")
    .description("List, extend, and delete files in your media library")
    .addCommand(
        new Command("list")
            .alias("ls")
            .description("List files in your media library with expiry dates")
            .option("--limit <n>", "Maximum number of items to return")
            .option("--cursor <cursor>", "Pagination cursor from a prior list")
            .option("-q, --query <text>", "Filter by filename, tag, or model")
            .option(
                "--source <source>",
                "Filter by source (uploaded or generated)",
            )
            .option(
                "--type <type>",
                "Filter by media type (image, video, audio, other)",
            )
            .action(listAction),
    )
    .addCommand(
        new Command("extend")
            .description(
                "Extend retention for a file (15 days or less remaining)",
            )
            .argument("<id>", "Media item ID")
            .option(
                "--stored-at <iso>",
                "storedAt timestamp from `polli media list --json`",
            )
            .action(extendAction),
    )
    .addCommand(
        new Command("delete")
            .alias("rm")
            .description(
                "Delete an uploaded file (or hide a generated file with --generated)",
            )
            .argument("<id>", "Media item ID")
            .option(
                "--generated",
                "Hide a generated file from your library instead of deleting an upload",
            )
            .action(deleteAction),
    )
    .addCommand(
        new Command("remove")
            .description("Hide a generated file from your media library")
            .argument("<id>", "Generated media item ID")
            .action(removeAction),
    );
