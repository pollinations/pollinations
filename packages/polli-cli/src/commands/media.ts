import { Command } from "commander";
import { media, requireKey } from "../lib/api.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

/** One item of `GET /media/mine` — the user's private media library. */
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

export interface MediaPage {
    items: MediaItem[];
    nextCursor: string | null;
    hasMore: boolean;
}

/** The media API lists at most 25 items per page. */
const PAGE_SIZE = 25;

/** How many pages `findItem` walks before giving up on a lookup. */
const LOOKUP_PAGES = 10;

const buildQuery = (params: Record<string, string | number | undefined>) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") query.set(key, String(value));
    }
    const text = query.toString();
    return text ? `?${text}` : "";
};

const listPage = async (
    key: string,
    params: Record<string, string | number | undefined>,
): Promise<MediaPage> =>
    media<MediaPage>(`/media/mine${buildQuery(params)}`, { apiKey: key });

/** Find one item by id, walking the library pages newest first. */
const findItem = async (
    key: string,
    id: string,
    maxPages = LOOKUP_PAGES,
): Promise<MediaItem | undefined> => {
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
        const result = await listPage(key, { limit: PAGE_SIZE, cursor });
        const item = result.items.find((entry) => entry.id === id);
        if (item) return item;
        if (!result.hasMore || !result.nextCursor) return undefined;
        cursor = result.nextCursor;
    }
    return undefined;
};

/** Human label for a library item: its file name, the model that made it, or its type. */
const itemLabel = (item: MediaItem) =>
    item.name || item.model || item.contentType || "-";

const formatSize = (size: number | null) => {
    if (size == null) return "-";
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
};

const list = new Command("list")
    .description("List the files in your media library with their expiry date")
    .option("--limit <n>", `Items per page (1-${PAGE_SIZE})`, String(PAGE_SIZE))
    .option("--cursor <cursor>", "Cursor from a previous page's nextCursor")
    .option("--q <query>", "Search by file name, tag or generating model")
    .option("--source <source>", "Only uploads or only generated files")
    .option("--type <type>", "Only image, video, audio or other files")
    .option("--all", "Follow the cursor and list every page")
    .action(async (opts) => {
        const key = requireKey();

        const limit = Number(opts.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE) {
            fail(`--limit must be a whole number between 1 and ${PAGE_SIZE}`);
        }

        try {
            let page = await listPage(key, {
                limit,
                cursor: opts.cursor,
                q: opts.q,
                source: opts.source,
                type: opts.type,
            });

            if (opts.all) {
                const items = [...page.items];
                while (page.hasMore && page.nextCursor) {
                    page = await listPage(key, {
                        limit,
                        cursor: page.nextCursor,
                        q: opts.q,
                        source: opts.source,
                        type: opts.type,
                    });
                    items.push(...page.items);
                }
                page = { items, nextCursor: null, hasMore: false };
            }

            if (getOutputMode() === "json") {
                process.stdout.write(`${JSON.stringify(page, null, 2)}\n`);
                return;
            }

            if (page.items.length === 0) {
                printInfo("No media found.");
                return;
            }

            printTable(
                page.items.map((item) => ({
                    id: item.id,
                    file: itemLabel(item),
                    source: item.source,
                    expires: item.expiresAt?.slice(0, 10) ?? "-",
                    size: formatSize(item.size),
                    url: item.url,
                })),
                ["id", "file", "source", "expires", "size", "url"],
            );
        } catch (err) {
            fail("Failed to list media", err);
        }
    });

const keep = new Command("keep")
    .description("Extend the expiry of a file that has 15 days or less left")
    .argument("<id>", "Media id (see `polli media list`)")
    .option(
        "--stored-at <timestamp>",
        "storedAt value from `polli media list --json` (looked up automatically when omitted)",
    )
    .action(async (id, opts) => {
        const key = requireKey();

        let storedAt = opts.storedAt;
        if (!storedAt) {
            const item = await findItem(key, id);
            if (item) {
                storedAt = item.storedAt;
            } else {
                fail(
                    `No file with id ${id} found in your media library (pass --stored-at to renew it anyway)`,
                );
            }
        }

        try {
            const result = await media<{ expiresAt: string }>(
                `/media/${encodeURIComponent(id)}/extend`,
                { apiKey: key, method: "POST", body: { storedAt } },
            );

            printSuccess(`Extended ${id} until ${result.expiresAt}.`);
            printResult({ id, expiresAt: result.expiresAt });
        } catch (err) {
            fail("Failed to extend media", err);
        }
    });

const remove = new Command("delete")
    .description(
        "Delete an uploaded file, or take a generated file out of your library",
    )
    .argument("<id>", "Media id (see `polli media list`)")
    .option(
        "--from-library",
        "Only take the file out of your library, never delete the file itself",
    )
    .action(async (id, opts) => {
        const key = requireKey();

        try {
            const item = await findItem(key, id);

            // Uploaded files can be deleted for real; generated files are shared
            // with everyone who made the same request, so they can only be
            // hidden from this library.
            if (opts.fromLibrary || (item && !item.canDelete)) {
                const result = await media<{ removed: boolean; id: string }>(
                    `/media/mine/${encodeURIComponent(id)}`,
                    { apiKey: key, method: "DELETE" },
                );
                printSuccess(`Removed ${result.id} from your media library.`);
                printResult({ id: result.id, removed: result.removed });
                return;
            }

            const result = await media<{ deleted: boolean; id: string }>(
                `/media/${encodeURIComponent(id)}`,
                { apiKey: key, method: "DELETE" },
            );
            printSuccess(`Deleted ${result.id}.`);
            printResult({ id: result.id, deleted: result.deleted });
        } catch (err) {
            fail("Failed to delete media", err);
        }
    });

export const mediaCommand = new Command("media")
    .description("Manage your media library (list, keep, delete)")
    .addCommand(list)
    .addCommand(keep)
    .addCommand(remove);
