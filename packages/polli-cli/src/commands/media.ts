import { Command } from "commander";
import { ApiError, media, requireKey } from "../lib/api.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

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

const PAGE_SIZE = 25;
const MAX_RETRIES = 3;
const DEFAULT_WAIT_MS = 1_000;
const MAX_WAIT_MS = 60_000;
const GENERATED_ID = /^[0-9a-f]{64}$/;
const SOURCES = ["uploaded", "generated"];
const TYPES = ["image", "video", "audio", "other"];

function parseLimit(value: string): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > PAGE_SIZE) {
        fail(`--limit must be an integer between 1 and ${PAGE_SIZE}`);
    }
    return n;
}

function listPath(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) search.set(key, String(value));
    }
    const qs = search.toString();
    return qs ? `/media/mine?${qs}` : "/media/mine";
}

/** Retry-After is either a number of seconds or an HTTP date. */
export function retryAfterMs(
    header: string | null | undefined,
    now = Date.now(),
): number | null {
    const text = header?.trim();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        return Math.max(0, Math.round(Number(text) * 1000));
    }
    const at = Date.parse(text);
    return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** Wrap a value so a shell runs it as one word, whatever it contains. */
export function shellQuote(value: string): string {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The media server allows 60 library requests a minute. Wait for Retry-After
 * on a 429 and continue, so a long `list --all` or `extend` keeps the pages it
 * already loaded. Gives up after MAX_RETRIES retries. */
async function mediaRequest<T>(
    path: string,
    options: Parameters<typeof media>[1] = {},
): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await media<T>(path, options);
        } catch (err) {
            if (
                !(err instanceof ApiError) ||
                err.status !== 429 ||
                attempt >= MAX_RETRIES
            ) {
                throw err;
            }
            const wait = Math.min(
                retryAfterMs(err.retryAfter) ?? DEFAULT_WAIT_MS * (attempt + 1),
                MAX_WAIT_MS,
            );
            printInfo(
                `Media server is busy (60 requests a minute). Waiting ${Math.ceil(wait / 1000)}s, then continuing.`,
            );
            await sleep(wait);
        }
    }
}

function printItems(items: MediaItem[]): void {
    printTable(
        items.map((item) => ({
            id: item.id,
            source: item.source,
            name: item.name ?? item.model ?? "-",
            type: item.contentType,
            size: item.size ?? "-",
            expires: item.expiresAt,
            url: item.url,
        })),
        ["id", "source", "name", "type", "size", "expires", "url"],
    );
}

/** Walk the library until the item shows up, so `storedAt` is its current version. */
async function findItem(
    key: string,
    id: string,
    source?: string,
    type?: string,
): Promise<MediaItem | undefined> {
    let cursor: string | null | undefined;
    for (;;) {
        const page = await mediaRequest<MediaPage>(
            listPath({
                limit: PAGE_SIZE,
                cursor: cursor ?? undefined,
                source,
                type,
            }),
            { apiKey: key },
        );
        const found = page.items.find((item) => item.id === id);
        if (found) return found;
        if (!page.hasMore || !page.nextCursor) return undefined;
        cursor = page.nextCursor;
    }
}

const list = new Command("list")
    .description(
        "List your uploaded files and generated media with their expiry",
    )
    .option(
        "--source <source>",
        "Only uploads or only generated files: uploaded|generated",
    )
    .option("--type <type>", "Only one media type: image|video|audio|other")
    .option(
        "--search <text>",
        "Search upload names, tags, or generated model ids",
    )
    .option("--limit <n>", `Items per page, 1-${PAGE_SIZE} (default 20)`)
    .option("--cursor <token>", "Continue from a nextCursor value")
    .option("--all", "Follow nextCursor and print every page")
    .action(async (opts) => {
        const key = requireKey();
        if (opts.source !== undefined && !SOURCES.includes(opts.source)) {
            fail("--source must be 'uploaded' or 'generated'");
        }
        if (opts.type !== undefined && !TYPES.includes(opts.type)) {
            fail("--type must be 'image', 'video', 'audio', or 'other'");
        }
        const limit =
            opts.limit !== undefined ? parseLimit(opts.limit) : undefined;
        if (opts.all && opts.cursor)
            fail("--all cannot be combined with --cursor");

        try {
            const page = await mediaRequest<MediaPage>(
                listPath({
                    limit,
                    cursor: opts.cursor,
                    q: opts.search,
                    source: opts.source,
                    type: opts.type,
                }),
                { apiKey: key },
            );
            let result: MediaPage = page;
            if (opts.all) {
                const items = [...page.items];
                let cursor = page.nextCursor;
                while (page.hasMore && cursor) {
                    const next = await mediaRequest<MediaPage>(
                        listPath({
                            limit,
                            cursor,
                            q: opts.search,
                            source: opts.source,
                            type: opts.type,
                        }),
                        { apiKey: key },
                    );
                    items.push(...next.items);
                    cursor = next.nextCursor;
                    if (!next.hasMore) break;
                }
                result = { items, nextCursor: null, hasMore: false };
            }

            if (getOutputMode() === "json") {
                printResult(result);
                return;
            }
            printItems(result.items);
            if (result.hasMore && result.nextCursor) {
                const args = ["polli media list"];
                if (opts.source) args.push(`--source ${opts.source}`);
                if (opts.type) args.push(`--type ${opts.type}`);
                if (opts.search) {
                    args.push(`--search ${shellQuote(opts.search)}`);
                }
                if (limit !== undefined) args.push(`--limit ${limit}`);
                args.push(`--cursor ${shellQuote(result.nextCursor)}`);
                printInfo(`More items: ${args.join(" ")}`);
            }
        } catch (err) {
            fail("Failed to list your media", err);
        }
    });

const extend = new Command("extend")
    .description(
        "Extend a file in your media library when it has 15 days or less left",
    )
    .argument("<id>", "Media id from `polli media list`")
    .option(
        "--stored-at <iso>",
        "The storedAt value from the list (looked up automatically when omitted)",
    )
    .action(async (id: string, opts) => {
        const key = requireKey();
        try {
            let storedAt: string | undefined = opts.storedAt;
            if (!storedAt) {
                const item = await findItem(key, id);
                if (!item) {
                    return fail(
                        `Media item not found in your library: ${id}. Run: polli media list --all`,
                    );
                }
                storedAt = item.storedAt;
            }
            const result = await mediaRequest<{ expiresAt: string }>(
                `/media/${encodeURIComponent(id)}/extend`,
                { method: "POST", body: { storedAt }, apiKey: key },
            );
            if (getOutputMode() === "json") {
                printResult({ id, expiresAt: result.expiresAt });
            } else {
                printSuccess(`Expires ${result.expiresAt}: ${id}`);
            }
        } catch (err) {
            fail("Failed to extend media", err);
        }
    });

const remove = new Command("delete")
    .description(
        "Delete one of your uploads, or remove a generated file from your library",
    )
    .argument("<id>", "Media id from `polli media list` or `polli upload`")
    .action(async (id: string) => {
        const key = requireKey();
        try {
            const path = encodeURIComponent(id);
            let result: Record<string, unknown>;
            let deleted = true;
            try {
                result = await mediaRequest<Record<string, unknown>>(
                    `/media/${path}`,
                    {
                        method: "DELETE",
                        apiKey: key,
                    },
                );
            } catch (err) {
                // Generated files have no upload to delete; hide them from your
                // list instead. They share the 64-hex id shape the server uses.
                if (
                    err instanceof ApiError &&
                    err.status === 404 &&
                    GENERATED_ID.test(id)
                ) {
                    result = await mediaRequest<Record<string, unknown>>(
                        `/media/mine/${path}`,
                        { method: "DELETE", apiKey: key },
                    );
                    deleted = false;
                } else {
                    throw err;
                }
            }
            if (getOutputMode() === "json") {
                printResult(result);
            } else if (deleted) {
                printSuccess(
                    `Deleted upload ${id}. Its URL stops working now; browsers may keep a downloaded copy for up to a day.`,
                );
            } else {
                printSuccess(
                    `Removed generated file ${id} from your library. Its URL keeps working until it expires.`,
                );
            }
        } catch (err) {
            fail("Failed to delete media", err);
        }
    });

export const mediaCommand = new Command("media")
    .description(
        "Manage your media library: list files with expiry, extend them, delete them",
    )
    .addCommand(list)
    .addCommand(extend)
    .addCommand(remove);
