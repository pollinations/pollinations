import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { POLLI_CLIENT } from "../lib/client.js";
import { MEDIA_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

const MAX_RETRIES = 3;
const MAX_LIMIT = 25;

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

interface PageQuery {
    limit?: number;
    cursor?: string;
    q?: string;
    source?: string;
    type?: string;
}

interface ListOptions {
    search?: string;
    source?: string;
    type?: string;
    limit?: string;
    cursor?: string;
    all?: boolean;
}

class MediaError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = "MediaError";
    }
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfterMs(value: string | null): number | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(trimmed);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/** POSIX shell-safe argument for the "More items" hint. */
export function shellQuote(value: string): string {
    if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
    return `'${value.replace(/'/g, "'\\''")}'`;
}

const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

async function mediaError(res: Response): Promise<MediaError> {
    const text = await res.text().catch(() => "");
    let message = text.trim();
    try {
        const parsed = JSON.parse(text) as {
            error?: unknown;
            message?: unknown;
        };
        if (typeof parsed.error === "string") message = parsed.error;
        else if (typeof parsed.message === "string") message = parsed.message;
    } catch {
        // Not JSON; keep the raw text.
    }
    if (!message) message = res.statusText || "Request failed";
    return new MediaError(res.status, `${res.status} ${message}`);
}

async function mediaRequest(
    path: string,
    key: string,
    init: RequestInit = {},
): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        const headers = new Headers(init.headers);
        headers.set("Authorization", `Bearer ${key}`);
        headers.set("X-Polli-Client", POLLI_CLIENT);
        if (init.body !== undefined) {
            headers.set("Content-Type", "application/json");
        }
        const res = await fetch(`${MEDIA_URL}${path}`, { ...init, headers });
        if (res.status === 429 && attempt < MAX_RETRIES) {
            const waitMs =
                parseRetryAfterMs(res.headers.get("Retry-After")) ?? 1000;
            await res.body?.cancel().catch(() => {});
            await sleep(waitMs);
            continue;
        }
        if (!res.ok) throw await mediaError(res);
        return res;
    }
}

async function mediaJson<T>(
    path: string,
    key: string,
    init: RequestInit = {},
): Promise<T> {
    return (await mediaRequest(path, key, init)).json() as Promise<T>;
}

export function normalizeMediaId(input: string): string {
    const value = input.trim();
    if (!value) fail("Media id is required");
    if (!/^https?:\/\//i.test(value)) return value;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return fail(`Invalid media URL: ${input}`);
    }
    const mediaOrigin = new URL(MEDIA_URL).origin;
    if (url.origin !== mediaOrigin) {
        return fail(`Media URL must be on ${mediaOrigin}`);
    }
    const segment = url.pathname.split("/").filter(Boolean).at(-1);
    if (!segment) return fail(`Invalid media URL: ${input}`);
    try {
        return decodeURIComponent(segment);
    } catch {
        return fail(`Invalid media URL: ${input}`);
    }
}

function pagePath(query: PageQuery): string {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    if (query.q !== undefined) params.set("q", query.q);
    if (query.source !== undefined) params.set("source", query.source);
    if (query.type !== undefined) params.set("type", query.type);
    const search = params.toString();
    return `/media/mine${search ? `?${search}` : ""}`;
}

async function fetchPage(key: string, query: PageQuery): Promise<MediaPage> {
    const page = await mediaJson<MediaPage>(pagePath(query), key);
    if (
        !page ||
        !Array.isArray(page.items) ||
        typeof page.hasMore !== "boolean"
    ) {
        throw new Error("Invalid media list response");
    }
    return page;
}

async function* libraryPages(
    key: string,
    query: PageQuery,
): AsyncGenerator<MediaPage> {
    const seen = new Set<string>();
    let cursor = query.cursor;
    if (cursor) seen.add(cursor);
    for (;;) {
        const page = await fetchPage(key, { ...query, cursor });
        yield page;
        if (!page.hasMore) return;
        const next = page.nextCursor;
        if (!next)
            throw new Error("Media list pagination is missing nextCursor");
        if (seen.has(next)) {
            throw new Error("Media list pagination repeated a cursor");
        }
        seen.add(next);
        cursor = next;
    }
}

function listQuery(opts: ListOptions): PageQuery {
    let limit: number | undefined;
    if (opts.limit !== undefined) {
        const parsed = Number(opts.limit);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
            fail(`--limit must be a whole number from 1 to ${MAX_LIMIT}`);
        }
        limit = parsed;
    }
    if (
        opts.source !== undefined &&
        opts.source !== "uploaded" &&
        opts.source !== "generated"
    ) {
        fail("--source must be 'uploaded' or 'generated'");
    }
    if (
        opts.type !== undefined &&
        !["image", "video", "audio", "other"].includes(opts.type)
    ) {
        fail("--type must be one of: image, video, audio, other");
    }
    return {
        limit,
        cursor: opts.cursor,
        q: opts.search,
        source: opts.source,
        type: opts.type,
    };
}

const formatExpires = (value: string) => value.replace(/\.\d+Z$/, "Z");

function renderPage(page: MediaPage): void {
    if (getOutputMode() === "json") {
        printResult(page);
        return;
    }
    printTable(
        page.items.map((item) => ({
            id: item.id,
            source: item.source,
            type: item.contentType,
            expires: formatExpires(item.expiresAt),
            name: item.name ?? item.model ?? "-",
        })),
        ["id", "source", "type", "expires", "name"],
    );
}

function nextPageCommand(
    opts: ListOptions,
    limit: number | undefined,
    cursor: string,
): string {
    const parts = ["polli media list"];
    if (opts.search !== undefined) {
        parts.push("--search", shellQuote(opts.search));
    }
    if (opts.source !== undefined) {
        parts.push("--source", shellQuote(opts.source));
    }
    if (opts.type !== undefined) {
        parts.push("--type", shellQuote(opts.type));
    }
    if (limit !== undefined) parts.push("--limit", String(limit));
    parts.push("--cursor", shellQuote(cursor));
    return parts.join(" ");
}

async function findItem(
    key: string,
    id: string,
): Promise<MediaItem | undefined> {
    for await (const page of libraryPages(key, { limit: MAX_LIMIT })) {
        const item = page.items.find((entry) => entry.id === id);
        if (item) return item;
    }
    return undefined;
}

const list = new Command("list")
    .description("List your uploaded and generated media with expiry dates")
    .option(
        "--search <text>",
        "Search file names, tags, or generated model IDs",
    )
    .option("--source <source>", "Only 'uploaded' or 'generated' files")
    .option("--type <type>", "Only 'image', 'video', 'audio', or 'other' files")
    .option("--limit <n>", "Items per page (1-25)")
    .option("--cursor <cursor>", "Continue from a previous page's nextCursor")
    .option("--all", "Fetch every page")
    .action(async (opts: ListOptions) => {
        const key = requireKey();
        try {
            const query = listQuery(opts);
            if (opts.all) {
                const items: MediaItem[] = [];
                for await (const page of libraryPages(key, query)) {
                    items.push(...page.items);
                }
                renderPage({ items, nextCursor: null, hasMore: false });
                return;
            }
            const page = await fetchPage(key, query);
            renderPage(page);
            if (getOutputMode() !== "json" && page.hasMore && page.nextCursor) {
                printInfo(
                    `More items: ${nextPageCommand(opts, query.limit, page.nextCursor)}`,
                );
            }
        } catch (err) {
            fail("Failed to list media", err);
        }
    });

const extend = new Command("extend")
    .description(
        "Renew a media file's 30-day lifetime (changes it in the last 15 days)",
    )
    .argument("<id>", "Media id or media.pollinations.ai URL")
    .option(
        "--stored-at <timestamp>",
        "Stored version timestamp from `polli media list --json` (otherwise looked up by id)",
    )
    .action(async (rawId: string, opts: { storedAt?: string }) => {
        const key = requireKey();
        try {
            const id = normalizeMediaId(rawId);
            let storedAt = opts.storedAt;
            if (storedAt === undefined) {
                const item = await findItem(key, id);
                if (!item) throw new Error(`Media item not found: ${id}`);
                storedAt = item.storedAt;
            }
            const result = await mediaJson<{ expiresAt: string }>(
                `/media/${encodeURIComponent(id)}/extend`,
                key,
                { method: "POST", body: JSON.stringify({ storedAt }) },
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
        "Delete an uploaded file, or remove a generated file from your library",
    )
    .argument("<id>", "Media id or media.pollinations.ai URL")
    .action(async (rawId: string) => {
        const key = requireKey();
        try {
            const id = normalizeMediaId(rawId);
            const encoded = encodeURIComponent(id);
            try {
                const deleted = await mediaJson<{ deleted: true; id: string }>(
                    `/media/${encoded}`,
                    key,
                    { method: "DELETE" },
                );
                if (getOutputMode() === "json") printResult(deleted);
                else printSuccess(`Deleted media: ${deleted.id}`);
                return;
            } catch (err) {
                // Generated files are not uploads; DELETE /media/{id} answers
                // 404 and the library removes them with DELETE /media/mine/{id}.
                if (!(err instanceof MediaError) || err.status !== 404) {
                    throw err;
                }
            }
            const removed = await mediaJson<{ removed: true; id: string }>(
                `/media/mine/${encoded}`,
                key,
                { method: "DELETE" },
            );
            if (getOutputMode() === "json") printResult(removed);
            else {
                printSuccess(
                    `Removed from library: ${removed.id} (its URL stays active until expiry)`,
                );
            }
        } catch (err) {
            fail("Failed to delete media", err);
        }
    });

export const mediaCommand = new Command("media")
    .description("Manage your media library (list, extend, delete)")
    .addCommand(list)
    .addCommand(extend)
    .addCommand(remove);
