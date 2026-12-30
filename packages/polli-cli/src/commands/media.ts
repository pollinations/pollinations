import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { MEDIA_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printTable,
} from "../lib/output.js";

interface MediaItem {
    id: string;
    url: string;
    source: "uploaded" | "generated";
    createdAt: string;
    contentType: string;
    size: number | null;
    name: string | null;
    tags: string[];
    model: string | null;
    canDelete: boolean;
    storedAt: string;
    expiresAt: string;
}

export interface MediaPage {
    items: MediaItem[];
    nextCursor: string | null;
    hasMore: boolean;
}

const PAGE_LIMIT = 25;
const SOURCES = ["uploaded", "generated"];
const TYPES = ["image", "video", "audio", "other"];

async function mediaRequest<T>(
    path: string,
    key: string,
    init: RequestInit = {},
): Promise<T> {
    const headers: Record<string, string> = {
        Authorization: `Bearer ${key}`,
    };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";

    const res = await fetch(`${MEDIA_URL}${path}`, { ...init, headers });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        let detail = text;
        try {
            const parsed = JSON.parse(text) as { error?: unknown };
            if (typeof parsed?.error === "string") detail = parsed.error;
        } catch {
            // Keep the raw response when it is not JSON.
        }
        fail(`${res.status} ${res.statusText}${detail ? `: ${detail}` : ""}`);
    }
    return (await res.json()) as T;
}

function parseLimit(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT) {
        fail(`--limit must be an integer between 1 and ${PAGE_LIMIT}`);
    }
    return limit;
}

function listPath(options: {
    limit?: number;
    cursor?: string;
    search?: string;
    source?: string;
    type?: string;
}): string {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.search) params.set("q", options.search);
    if (options.source) params.set("source", options.source);
    if (options.type) params.set("type", options.type);
    const query = params.toString();
    return `/media/mine${query ? `?${query}` : ""}`;
}

async function listPage(path: string, key: string): Promise<MediaPage> {
    return mediaRequest<MediaPage>(path, key);
}

async function findItem(
    id: string,
    key: string,
): Promise<MediaItem | undefined> {
    let cursor: string | undefined;
    for (;;) {
        const page = await listPage(
            listPath({ limit: PAGE_LIMIT, cursor }),
            key,
        );
        const found = page.items.find((item) => item.id === id);
        if (found) return found;
        if (!page.hasMore || !page.nextCursor) return undefined;
        cursor = page.nextCursor;
    }
}

function printPage(page: MediaPage, showNext: boolean): void {
    if (getOutputMode() === "json") {
        printResult(page);
        return;
    }
    printTable(
        page.items.map((item) => ({
            id: item.id,
            source: item.source,
            name: item.name ?? item.model ?? "-",
            type: item.contentType,
            size: item.size ?? "-",
            expires: item.expiresAt,
        })),
        ["id", "source", "name", "type", "size", "expires"],
    );
    if (showNext && page.nextCursor) {
        printInfo(
            `More files available. Run again with --cursor ${page.nextCursor}`,
        );
    }
}

const list = new Command("list")
    .description("List your uploads and generated files with their expiry")
    .option("--limit <n>", `Files per page (1-${PAGE_LIMIT})`)
    .option("--cursor <cursor>", "Cursor from a previous page")
    .option("--search <text>", "Search upload names, tags or models")
    .option("--source <source>", "Only uploaded or generated files")
    .option("--type <type>", "Only image, video, audio or other files")
    .option("--all", "Fetch every page")
    .action(
        async (opts: {
            limit?: string;
            cursor?: string;
            search?: string;
            source?: string;
            type?: string;
            all?: boolean;
        }) => {
            const key = requireKey();
            if (opts.source && !SOURCES.includes(opts.source)) {
                fail(`--source must be one of: ${SOURCES.join(", ")}`);
            }
            if (opts.type && !TYPES.includes(opts.type)) {
                fail(`--type must be one of: ${TYPES.join(", ")}`);
            }
            const limit = parseLimit(opts.limit);
            const path = listPath({
                limit,
                cursor: opts.cursor,
                search: opts.search,
                source: opts.source,
                type: opts.type,
            });

            if (!opts.all) {
                const page = await listPage(path, key);
                printPage(page, true);
                return;
            }

            const items: MediaItem[] = [];
            let nextCursor: string | null | undefined = opts.cursor;
            do {
                const page = await listPage(
                    listPath({
                        limit: limit ?? PAGE_LIMIT,
                        cursor: nextCursor ?? undefined,
                        search: opts.search,
                        source: opts.source,
                        type: opts.type,
                    }),
                    key,
                );
                items.push(...page.items);
                nextCursor =
                    page.hasMore && page.nextCursor
                        ? page.nextCursor
                        : undefined;
            } while (nextCursor);
            printPage({ items, nextCursor: null, hasMore: false }, false);
        },
    );

const extend = new Command("extend")
    .description(
        "Renew a file with 15 days or less left, keeping its public URL",
    )
    .argument("<id>", "File ID from polli media list")
    .action(async (id: string) => {
        const key = requireKey();
        const item = await findItem(id, key);
        if (!item) {
            fail(
                `No file with id "${id}" in your library. Run: polli media list`,
            );
        }
        const result = await mediaRequest<{ expiresAt: string }>(
            `/media/${encodeURIComponent(id)}/extend`,
            key,
            {
                method: "POST",
                body: JSON.stringify({ storedAt: item.storedAt }),
            },
        );
        printResult({ id, expiresAt: result.expiresAt });
    });

const deleteFile = new Command("delete")
    .description("Permanently delete one of your uploads")
    .argument("<id>", "File ID from polli media list")
    .action(async (id: string) => {
        const key = requireKey();
        printResult(
            await mediaRequest<{ deleted: true; id: string }>(
                `/media/${encodeURIComponent(id)}`,
                key,
                { method: "DELETE" },
            ),
        );
    });

const remove = new Command("remove")
    .description("Hide a generated file from your library")
    .argument("<id>", "File ID from polli media list")
    .action(async (id: string) => {
        const key = requireKey();
        printResult(
            await mediaRequest<{ removed: true; id: string }>(
                `/media/mine/${encodeURIComponent(id)}`,
                key,
                { method: "DELETE" },
            ),
        );
    });

export const mediaCommand = new Command("media")
    .description("List, extend and delete files in your media library")
    .addCommand(list)
    .addCommand(extend)
    .addCommand(deleteFile)
    .addCommand(remove);
