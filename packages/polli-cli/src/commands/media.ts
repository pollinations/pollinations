import chalk from "chalk";
import { Command, Option } from "commander";
import { ApiError, media, requireKey } from "../lib/api.js";
import { numberOption } from "../lib/number-option.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

/** Largest page GET /media/mine serves (MEDIA_LIBRARY_PAGE_SIZE server-side). */
const MAX_PAGE_SIZE = 25;

/**
 * Pages `extend` scans to find an id's storedAt when --stored-at is omitted.
 * Listing shares a 60 requests/minute account limit with extend and delete,
 * so the scan stops well short of it and points at --stored-at instead.
 */
const MAX_SCAN_PAGES = 40;

interface MediaItem {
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

interface MediaPage {
    items: MediaItem[];
    nextCursor: string | null;
    hasMore: boolean;
}

/**
 * Accept a media id or the file's public URL (what `polli upload` prints)
 * and return the id. Anything else is rejected locally, before any request.
 */
export const parseMediaId = (input: string): string => {
    const trimmed = input.trim();
    let id = trimmed;
    if (/^https?:\/\//i.test(trimmed)) {
        let pathname: string;
        try {
            pathname = new URL(trimmed).pathname;
        } catch {
            return fail(`Not a valid media URL: ${input}`);
        }
        const segment = pathname.split("/").filter(Boolean).at(-1) ?? "";
        try {
            id = decodeURIComponent(segment);
        } catch {
            return fail(`Not a valid media URL: ${input}`);
        }
    }
    if (!id || /[\s/?#]/.test(id)) {
        fail(`Not a valid media id: ${input}`);
    }
    return id;
};

export const formatSize = (bytes: number | null): string => {
    if (bytes === null) return "-";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
};

const formatExpiry = (expiresAt: string): string => {
    const days = Math.ceil((Date.parse(expiresAt) - Date.now()) / 86_400_000);
    const date = expiresAt.slice(0, 10);
    return days > 0 ? `${date} (${days}d)` : date;
};

const listPage = (key: string, params: URLSearchParams): Promise<MediaPage> =>
    media<MediaPage>(`/media/mine?${params}`, { apiKey: key });

const list = new Command("list")
    .description(
        "List your uploads and generated files, newest first, with expiry dates",
    )
    .option(
        "--limit <n>",
        `Items per page, 1-${MAX_PAGE_SIZE} (default 20, or ${MAX_PAGE_SIZE} with --all)`,
    )
    .option("--cursor <cursor>", "Page cursor from a previous --json list")
    .option(
        "--search <text>",
        "Match part of a file name, tag, or generating model",
    )
    .addOption(
        new Option(
            "--source <source>",
            "Only uploads or generated files",
        ).choices(["uploaded", "generated"]),
    )
    .addOption(
        new Option("--type <type>", "Only one kind of file").choices([
            "image",
            "video",
            "audio",
            "other",
        ]),
    )
    .option("--all", "Follow cursors and list every matching item")
    .action(async (opts) => {
        const key = requireKey();
        const params = new URLSearchParams();
        if (opts.limit !== undefined) {
            params.set(
                "limit",
                String(
                    numberOption("--limit", opts.limit, 1, MAX_PAGE_SIZE, true),
                ),
            );
        } else if (opts.all) {
            params.set("limit", String(MAX_PAGE_SIZE));
        }
        if (opts.cursor !== undefined) params.set("cursor", opts.cursor);
        if (opts.search !== undefined) {
            const search = opts.search.trim();
            if (!search || search.length > 100) {
                fail("--search must be 1-100 characters");
            }
            params.set("q", search);
        }
        if (opts.source !== undefined) params.set("source", opts.source);
        if (opts.type !== undefined) params.set("type", opts.type);

        try {
            const items: MediaItem[] = [];
            let page = await listPage(key, params);
            items.push(...page.items);
            const seenCursors = new Set<string>();
            while (
                opts.all &&
                page.hasMore &&
                page.nextCursor &&
                !seenCursors.has(page.nextCursor)
            ) {
                seenCursors.add(page.nextCursor);
                params.set("cursor", page.nextCursor);
                page = await listPage(key, params);
                items.push(...page.items);
            }

            if (getOutputMode() === "json") {
                printResult({
                    items,
                    nextCursor: page.nextCursor,
                    hasMore: page.hasMore,
                });
                return;
            }
            if (items.length === 0) {
                printInfo("No media found.");
                return;
            }
            printTable(
                items.map((item) => ({
                    id: chalk.dim(item.id),
                    name: item.name ?? item.model ?? "-",
                    source: item.source,
                    type: item.contentType,
                    size: formatSize(item.size),
                    expires: formatExpiry(item.expiresAt),
                })),
                ["id", "name", "source", "type", "size", "expires"],
            );
            if (page.hasMore && page.nextCursor) {
                printInfo(
                    `More media available. Next page: polli media list --cursor ${page.nextCursor} (or --all)`,
                );
            }
        } catch (err) {
            fail("Failed to list media", err);
        }
    });

/** Find an item in the library by id, newest first, for its storedAt. */
const findItem = async (
    key: string,
    id: string,
): Promise<{ item?: MediaItem; scanned: number; exhausted: boolean }> => {
    const params = new URLSearchParams({ limit: String(MAX_PAGE_SIZE) });
    let scanned = 0;
    for (let page = 0; page < MAX_SCAN_PAGES; page++) {
        const result = await listPage(key, params);
        scanned += result.items.length;
        const item = result.items.find((entry) => entry.id === id);
        if (item) return { item, scanned, exhausted: false };
        if (!result.hasMore || !result.nextCursor) {
            return { scanned, exhausted: true };
        }
        params.set("cursor", result.nextCursor);
    }
    return { scanned, exhausted: false };
};

const extend = new Command("extend")
    .description(
        "Extend a file's life: renews it for 30 days once it is in its last 15 days (before that, confirms the current expiry)",
    )
    .argument("<id>", "Media id or file URL, from `polli media list`")
    .option(
        "--stored-at <timestamp>",
        "The item's storedAt from `polli media list --json`; skips the library lookup",
    )
    .action(async (input: string, opts) => {
        const key = requireKey();
        const id = parseMediaId(input);
        let storedAt: string | undefined = opts.storedAt;
        if (storedAt !== undefined && !Number.isFinite(Date.parse(storedAt))) {
            fail(
                "--stored-at must be an ISO-8601 timestamp (copy storedAt from `polli media list --json`)",
            );
        }

        try {
            let previousExpiry: string | undefined;
            if (storedAt === undefined) {
                const found = await findItem(key, id);
                if (!found.item) {
                    fail(
                        found.exhausted
                            ? `Media item not found in your library: ${id}`
                            : `${id} is not among your newest ${found.scanned} media items. Pass --stored-at from \`polli media list --json\` to extend it directly.`,
                    );
                }
                storedAt = found.item.storedAt;
                previousExpiry = found.item.expiresAt;
            }

            const result = await media<{ expiresAt: string }>(
                `/media/${encodeURIComponent(id)}/extend`,
                { apiKey: key, method: "POST", body: { storedAt } },
            );

            if (previousExpiry !== undefined) {
                if (result.expiresAt > previousExpiry) {
                    printSuccess(
                        `Extended ${id} to ${result.expiresAt.slice(0, 10)}.`,
                    );
                } else {
                    printInfo(
                        "No change: files renew in their last 15 days, so the current expiry stands.",
                    );
                }
            }
            printResult({ id, expiresAt: result.expiresAt });
        } catch (err) {
            fail("Failed to extend media", err);
        }
    });

const deleteMedia = new Command("delete")
    .description(
        "Delete an upload, or remove a generated file from your library",
    )
    .argument("<id>", "Media id or file URL, from `polli media list`")
    .action(async (input: string) => {
        const key = requireKey();
        const id = parseMediaId(input);
        const path = encodeURIComponent(id);

        try {
            let result: { deleted?: true; removed?: true; id: string };
            try {
                result = await media(`/media/${path}`, {
                    apiKey: key,
                    method: "DELETE",
                });
            } catch (err) {
                // Generated files have no catalog entry to delete (404);
                // they can only be hidden from your library.
                if (!(err instanceof ApiError) || err.status !== 404) {
                    throw err;
                }
                try {
                    result = await media(`/media/mine/${path}`, {
                        apiKey: key,
                        method: "DELETE",
                    });
                } catch (removeErr) {
                    if (
                        removeErr instanceof ApiError &&
                        removeErr.status === 404
                    ) {
                        fail(`Media item not found: ${id}`);
                    }
                    throw removeErr;
                }
            }

            if (result.deleted) {
                printSuccess(`Deleted ${id}.`);
            } else {
                printSuccess(`Removed ${id} from your library.`);
                printInfo(
                    "Generated files are shared, so the file stays at its URL until it expires.",
                );
            }
            if (getOutputMode() === "json") printResult(result);
        } catch (err) {
            fail("Failed to delete media", err);
        }
    });

export const mediaCommand = new Command("media")
    .description(
        "Manage your media library: list files with expiry, extend, delete (same as the dashboard Media page)",
    )
    .addCommand(list)
    .addCommand(extend)
    .addCommand(deleteMedia);
