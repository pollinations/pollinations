import chalk from "chalk";
import { Command } from "commander";
import { media, requireKey } from "../lib/api.js";
import { confirm } from "../lib/confirm.js";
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
const SOURCES = ["uploaded", "generated"];
const TYPES = ["image", "video", "audio", "other"];
const DAY_MS = 86_400_000;
const EXTEND_WINDOW_DAYS = 15;

export const mediaLabel = (item: MediaItem): string =>
    item.name ?? item.model ?? "-";

export function formatMediaDate(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Days until expiry, rounded up. Negative or zero means expired. */
export function daysUntilExpiry(expiresAt: string, now = Date.now()): number {
    const expires = Date.parse(expiresAt);
    if (Number.isNaN(expires)) return Number.NaN;
    return Math.ceil((expires - now) / DAY_MS);
}

/** Human "time left" cell with a color for expired, soon and safe files. */
export function expiryLabel(expiresAt: string, now = Date.now()): string {
    const days = daysUntilExpiry(expiresAt, now);
    if (Number.isNaN(days)) return expiresAt;
    if (days <= 0) return chalk.red("expired");
    const text = `${days}d left`;
    if (days <= EXTEND_WINDOW_DAYS) return chalk.yellow(text);
    return chalk.green(text);
}

function parseLimit(value: string): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > PAGE_SIZE) {
        fail(`--limit must be an integer between 1 and ${PAGE_SIZE}`);
    }
    return n;
}

function parseSearch(value: string): string {
    const query = value.trim();
    if (query.length < 1 || query.length > 100) {
        fail("--search must be between 1 and 100 characters");
    }
    return query;
}

function listPath(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) search.set(key, String(value));
    }
    const qs = search.toString();
    return qs ? `/media/mine?${qs}` : "/media/mine";
}

function printItems(items: MediaItem[]): void {
    const now = Date.now();
    printTable(
        items.map((item) => ({
            name: mediaLabel(item),
            id: item.id,
            source: item.source,
            uploaded: formatMediaDate(item.createdAt),
            expires: formatMediaDate(item.expiresAt),
            left: expiryLabel(item.expiresAt, now),
            url: item.url,
        })),
        ["name", "id", "source", "uploaded", "expires", "left", "url"],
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
    const seen = new Set<string>();
    for (;;) {
        const page = await media<MediaPage>(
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
        // An API bug that repeats a cursor must not loop forever.
        if (seen.has(page.nextCursor)) return undefined;
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
    }
}

const list = new Command("list")
    .alias("ls")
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
        "Search upload names, tags, or generated model ids (1-100 chars)",
    )
    .option("--limit <n>", `Items per page, 1-${PAGE_SIZE} (default 20)`)
    .option("--cursor <token>", "Continue from a nextCursor value")
    .option("--all", "Follow nextCursor and print every page")
    .action(async (opts) => {
        if (opts.source !== undefined && !SOURCES.includes(opts.source)) {
            fail("--source must be 'uploaded' or 'generated'");
        }
        if (opts.type !== undefined && !TYPES.includes(opts.type)) {
            fail("--type must be 'image', 'video', 'audio', or 'other'");
        }
        const limit =
            opts.limit !== undefined ? parseLimit(opts.limit) : undefined;
        const search =
            opts.search !== undefined ? parseSearch(opts.search) : undefined;
        if (opts.all && opts.cursor) {
            fail("--all cannot be combined with --cursor");
        }
        const key = requireKey();

        try {
            const page = await media<MediaPage>(
                listPath({
                    limit,
                    cursor: opts.cursor,
                    q: search,
                    source: opts.source,
                    type: opts.type,
                }),
                { apiKey: key },
            );
            let result: MediaPage = page;
            if (opts.all) {
                const items = [...page.items];
                let cursor = page.nextCursor;
                const seen = new Set<string>();
                while (page.hasMore && cursor && !seen.has(cursor)) {
                    seen.add(cursor);
                    const next = await media<MediaPage>(
                        listPath({
                            limit,
                            cursor,
                            q: search,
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
                printInfo(
                    `More items: polli media list --cursor ${result.nextCursor}`,
                );
            }
        } catch (error) {
            fail("Failed to list your media", error);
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
        if (
            opts.storedAt !== undefined &&
            Number.isNaN(Date.parse(opts.storedAt))
        ) {
            fail("--stored-at must be an ISO-8601 timestamp");
        }
        const key = requireKey();
        try {
            let storedAt: string | undefined = opts.storedAt;
            let previousExpiresAt: string | null = null;
            if (!storedAt) {
                const item = await findItem(key, id);
                if (!item) {
                    return fail(
                        `Media item not found in your library: ${id}. Run: polli media list --all`,
                    );
                }
                storedAt = item.storedAt;
                previousExpiresAt = item.expiresAt;
            }
            const result = await media<{ expiresAt: string }>(
                `/media/${encodeURIComponent(id)}/extend`,
                { method: "POST", body: { storedAt }, apiKey: key },
            );
            if (getOutputMode() === "json") {
                printResult({
                    id,
                    previousExpiresAt,
                    expiresAt: result.expiresAt,
                });
                return;
            }
            printSuccess(`Extended media ${id}`);
            if (previousExpiresAt) {
                printInfo(
                    `Previous expiry: ${formatMediaDate(previousExpiresAt)}`,
                );
            } else {
                printInfo("Previous expiry: unknown (no library lookup)");
            }
            printResult({ expiresAt: formatMediaDate(result.expiresAt) });
        } catch (error) {
            fail("Failed to extend media", error);
        }
    });

const remove = new Command("delete")
    .alias("rm")
    .description(
        "Delete an upload (its URL stops working), or remove a generated file from your library",
    )
    .argument("<id>", "Media id from `polli media list`")
    .option("-y, --yes", "Skip the confirmation prompt")
    .action(async (id: string, opts) => {
        const key = requireKey();
        try {
            const item = await findItem(key, id);
            const name = item ? mediaLabel(item) : "(name unavailable)";
            const canDelete = item?.canDelete ?? true;
            if (!opts.yes) {
                const question = canDelete
                    ? `Delete upload "${name}" (id: ${id})? This removes the file and its URL stops working. [y/N] `
                    : `Remove generated file "${name}" (id: ${id}) from your library? The file stays at its URL until it expires. [y/N] `;
                const ok = await confirm(question);
                if (!ok) {
                    if (getOutputMode() === "json") {
                        printResult({ id, cancelled: true });
                    } else {
                        printInfo("Cancelled. Nothing was deleted.");
                    }
                    return;
                }
            }
            const result = canDelete
                ? await media<{ deleted: true; id: string }>(
                      `/media/${encodeURIComponent(id)}`,
                      { method: "DELETE", apiKey: key },
                  )
                : await media<{ removed: true; id: string }>(
                      `/media/mine/${encodeURIComponent(id)}`,
                      { method: "DELETE", apiKey: key },
                  );
            if (getOutputMode() === "json") {
                printResult({ ...result, id });
                return;
            }
            if (canDelete) {
                printSuccess(`Deleted upload "${name}" (${id})`);
                printInfo(
                    "Its URL stops working now. Browsers may keep a copy they already downloaded for up to a day.",
                );
            } else {
                printSuccess(
                    `Removed generated file "${name}" (${id}) from your library`,
                );
                printInfo(
                    "The file stays at its URL until it expires. Receiving it again adds it back to your library.",
                );
            }
        } catch (error) {
            fail("Failed to delete media", error);
        }
    });

export const mediaCommand = new Command("media")
    .description("Manage your media library: list, extend, delete")
    .addCommand(list)
    .addCommand(extend)
    .addCommand(remove);
