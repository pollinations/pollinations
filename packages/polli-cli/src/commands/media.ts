import { createInterface } from "node:readline/promises";
import { Command } from "commander";
import { ApiError, media, requireKey } from "../lib/api.js";
import { numberOption } from "../lib/number-option.js";
import {
    ExitSignal,
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
    printWarn,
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

/** The media library lists at most 25 items per page. */
const PAGE_SIZE = 25;
/** Listing, extending and removing share 60 requests/minute per account. */
const MAX_RETRIES = 3;
const DEFAULT_WAIT_MS = 1_000;

const SOURCES = ["uploaded", "generated"] as const;
const TYPES = ["image", "video", "audio", "other"] as const;

/** Milliseconds to wait before retrying a 429, honouring Retry-After. */
export const retryAfterMs = (
    header: string | null,
    now: number = Date.now(),
): number => {
    if (!header?.trim()) return DEFAULT_WAIT_MS;
    const seconds = Number(header.trim());
    if (Number.isFinite(seconds) && seconds >= 0)
        return Math.round(seconds * 1000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
    return DEFAULT_WAIT_MS;
};

const wait = (ms: number) =>
    ms > 0
        ? new Promise((resolve) => setTimeout(resolve, ms))
        : Promise.resolve();

/**
 * One media-library request with 429 backoff: the library endpoints share a
 * 60-requests-per-minute budget, so `--all` walks can hit the limit
 * mid-pagination. Waits out Retry-After (capped retries) instead of failing
 * a long listing halfway through.
 */
const requestWithRetry = async <T>(run: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
        try {
            return await run();
        } catch (err) {
            const retryable = err instanceof ApiError && err.status === 429;
            if (!retryable || attempt >= MAX_RETRIES) throw err;
            const waitMs = retryAfterMs(err.retryAfter);
            printWarn(
                `Rate limited — retrying in ${Math.max(1, Math.round(waitMs / 1000))}s (attempt ${attempt + 2} of ${MAX_RETRIES + 1})`,
            );
            await wait(waitMs);
        }
    }
};

const listPage = (
    key: string,
    params: {
        limit: number;
        cursor?: string;
        q?: string;
        source?: string;
        type?: string;
    },
): Promise<MediaPage> => {
    const query = new URLSearchParams({ limit: String(params.limit) });
    if (params.cursor) query.set("cursor", params.cursor);
    if (params.q) query.set("q", params.q);
    if (params.source) query.set("source", params.source);
    if (params.type) query.set("type", params.type);
    return requestWithRetry(() =>
        media<MediaPage>(`/media/mine?${query}`, { apiKey: key }),
    );
};

/** Find one library item by scanning pages (newest first). */
const findItem = async (
    key: string,
    id: string,
    filters: { q?: string; source?: string; type?: string } = {},
): Promise<MediaItem | null> => {
    let cursor: string | undefined;
    for (;;) {
        const page = await listPage(key, {
            limit: PAGE_SIZE,
            cursor,
            ...filters,
        });
        const hit = page.items.find((item) => item.id === id);
        if (hit) return hit;
        if (!page.hasMore || !page.nextCursor) return null;
        cursor = page.nextCursor;
    }
};

/** Human label for a row: the upload's file name, else its generating model. */
const itemLabel = (item: MediaItem): string =>
    item.name ?? item.model ?? item.contentType ?? "-";

/** "1234" → "1.2 KB"; null size (unknown) → "-". */
const formatSize = (size: number | null): string => {
    if (size === null) return "-";
    if (size < 1024) return `${size} B`;
    const units = ["KB", "MB", "GB"];
    let value = size / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

/** Days until expiry, floored; "-" when unparseable. */
const daysLeft = (expiresAt: string): string => {
    const ms = Date.parse(expiresAt) - Date.now();
    if (Number.isNaN(ms)) return "-";
    return String(Math.max(0, Math.floor(ms / 86_400_000)));
};

const isHuman = () => getOutputMode() === "human";

/** Type the id back to confirm a real delete; scripts pass --yes instead. */
const confirmDelete = async (
    item: MediaItem,
    opts: { yes?: boolean },
): Promise<boolean> => {
    if (opts.yes) return true;
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        fail(
            `Refusing to delete ${item.id} without confirmation in a non-interactive shell. Re-run with --yes to delete it.`,
        );
    }
    const prompt = createInterface({
        input: process.stdin,
        output: process.stderr,
    });
    try {
        const answer = await prompt.question(
            `Delete "${itemLabel(item)}" (${item.id}) permanently? Its URL stops working at once. Type the id to confirm: `,
        );
        return answer.trim() === item.id;
    } finally {
        prompt.close();
    }
};

const listCommand = new Command("list")
    .description("List your media library with each file's expiry")
    .option("--limit <n>", `Page size, 1-${PAGE_SIZE} (default ${PAGE_SIZE})`)
    .option("--cursor <cursor>", "Cursor from a previous page's nextCursor")
    .option("--q <query>", "Search by file name, tag or generating model")
    .option("--source <source>", "Only uploaded or only generated files")
    .option("--type <type>", "Only image, video, audio or other files")
    .option("--all", "Follow the cursor and list every page")
    .action(async (opts) => {
        const key = requireKey();

        const limit =
            opts.limit === undefined
                ? PAGE_SIZE
                : numberOption("--limit", opts.limit, 1, PAGE_SIZE, true);
        if (opts.source !== undefined && !SOURCES.includes(opts.source))
            fail(
                `--source must be one of: ${SOURCES.join(", ")} (got "${opts.source}")`,
            );
        if (opts.type !== undefined && !TYPES.includes(opts.type))
            fail(
                `--type must be one of: ${TYPES.join(", ")} (got "${opts.type}")`,
            );
        const q = opts.q?.trim() ? opts.q.trim() : undefined;
        if (q !== undefined && q.length > 100)
            fail("--q must be at most 100 characters");

        try {
            let page = await listPage(key, {
                limit,
                cursor: opts.cursor,
                q,
                source: opts.source,
                type: opts.type,
            });

            if (opts.all) {
                const items = [...page.items];
                while (page.hasMore && page.nextCursor) {
                    page = await listPage(key, {
                        limit,
                        cursor: page.nextCursor,
                        q,
                        source: opts.source,
                        type: opts.type,
                    });
                    items.push(...page.items);
                }
                page = { items, nextCursor: null, hasMore: false };
            }

            if (!isHuman()) {
                printResult(page);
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
                    days_left: daysLeft(item.expiresAt),
                    size: formatSize(item.size),
                    url: item.url,
                })),
                ["id", "file", "source", "expires", "days_left", "size", "url"],
            );

            if (page.hasMore && page.nextCursor) {
                printInfo(
                    `More items: polli media list --cursor ${page.nextCursor}`,
                );
            }
        } catch (err) {
            if (err instanceof ExitSignal) throw err;
            fail("Failed to list media", err);
        }
    });

const extendCommand = new Command("extend")
    .description("Extend a file's expiry (files with 15 days or less left)")
    .argument("<id>", "Media id (see `polli media list`)")
    .option(
        "--stored-at <timestamp>",
        "storedAt value from `polli media list --json` (looked up automatically when omitted)",
    )
    .action(async (id: string, opts) => {
        const key = requireKey();

        try {
            let storedAt = opts.storedAt;
            if (!storedAt) {
                const item = await findItem(key, id);
                if (!item) {
                    fail(
                        `No file with id ${id} found in your media library (pass --stored-at to renew it anyway)`,
                    );
                }
                storedAt = item.storedAt;
            }

            const result = await requestWithRetry(() =>
                media<{ expiresAt: string }>(
                    `/media/${encodeURIComponent(id)}/extend`,
                    { apiKey: key, method: "POST", body: { storedAt } },
                ),
            );

            if (isHuman())
                printSuccess(`Extended ${id} until ${result.expiresAt}.`);
            printResult({ id, expiresAt: result.expiresAt });
        } catch (err) {
            if (err instanceof ExitSignal) throw err;
            if (err instanceof ApiError && err.status === 404) {
                fail(
                    `Could not extend ${id}: entry missing, expired or replaced. Run \`polli media list --json\` for the current storedAt.`,
                    err,
                );
            }
            fail("Failed to extend media", err);
        }
    });

const deleteCommand = new Command("delete")
    .description(
        "Delete an uploaded file, or remove a generated file from your library",
    )
    .argument("<id>", "Media id (see `polli media list`)")
    .option(
        "--from-library",
        "Only remove the file from your library; never delete the file itself",
    )
    .option("--yes", "Skip the confirmation prompt (required in scripts)")
    .action(
        async (id: string, opts: { fromLibrary?: boolean; yes?: boolean }) => {
            const key = requireKey();

            try {
                const item = await findItem(key, id);
                if (!item) {
                    fail(
                        `No file with id ${id} found in your media library. Run \`polli media list\` to check the id.`,
                    );
                }

                // Uploaded files can be deleted for real (their URL 404s at
                // once). Generated files are shared by everyone who sent the
                // same request, so they can only leave this library.
                const hideOnly = Boolean(opts.fromLibrary) || !item.canDelete;

                if (!hideOnly) {
                    const confirmed = await confirmDelete(item, opts);
                    if (!confirmed) {
                        printInfo(`Aborted — ${id} was not deleted.`);
                        return;
                    }
                }

                if (hideOnly) {
                    const result = await requestWithRetry(() =>
                        media<{ removed: boolean; id: string }>(
                            `/media/mine/${encodeURIComponent(id)}`,
                            { apiKey: key, method: "DELETE" },
                        ),
                    );
                    if (isHuman())
                        printSuccess(
                            `Removed ${result.id} from your media library (the file itself stays at its URL until it expires).`,
                        );
                    printResult({ id: result.id, removed: result.removed });
                    return;
                }

                const result = await requestWithRetry(() =>
                    media<{ deleted: boolean; id: string }>(
                        `/media/${encodeURIComponent(id)}`,
                        { apiKey: key, method: "DELETE" },
                    ),
                );
                if (isHuman()) printSuccess(`Deleted ${result.id}.`);
                printResult({ id: result.id, deleted: result.deleted });
            } catch (err) {
                if (err instanceof ExitSignal) throw err;
                fail("Failed to delete media", err);
            }
        },
    );

export const mediaCommand = new Command("media")
    .description(
        "Manage your media library: list files with their expiry, extend a file, delete a file",
    )
    .addCommand(listCommand)
    .addCommand(extendCommand)
    .addCommand(deleteCommand);
