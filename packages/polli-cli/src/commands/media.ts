import { Command, Option } from "commander";
import { media, requireKey } from "../lib/api.js";
import { numberOption } from "../lib/number-option.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printTable,
} from "../lib/output.js";

interface MediaPage {
    items: {
        id: string;
        source: string;
        name: string | null;
        model: string | null;
        storedAt: string;
        expiresAt: string;
        canDelete: boolean;
    }[];
    hasMore: boolean;
    nextCursor: string | null;
}

function fileId(id: string) {
    if (!id || id === "." || id === ".." || /[/\\\s\p{Cc}]/u.test(id)) {
        fail("Use a file ID from polli media list, not a URL or path.");
    }
    return encodeURIComponent(id);
}

const list = new Command("list")
    .description("List your uploads and generations, newest first")
    .option("--limit <n>", "Page size (1–25)", "20")
    .option("--cursor <cursor>", "Continue from the previous page")
    .option("--all", "Follow all pages, starting at --cursor if supplied")
    .option("--query <text>", "Search by filename, tag or model")
    .addOption(
        new Option("--source <source>").choices(["uploaded", "generated"]),
    )
    .addOption(
        new Option("--type <type>").choices([
            "image",
            "video",
            "audio",
            "other",
        ]),
    )
    .action(async (opts) => {
        const apiKey = requireKey();
        const limit = numberOption("--limit", opts.limit, 1, 25, true);
        const query = new URLSearchParams({ limit: String(limit) });
        if (opts.cursor !== undefined) query.set("cursor", opts.cursor);
        if (opts.query !== undefined) query.set("q", opts.query);
        if (opts.source) query.set("source", opts.source);
        if (opts.type) query.set("type", opts.type);

        const page = await media<MediaPage>(`/media/mine?${query}`, { apiKey });
        if (opts.all) {
            const seen = new Set<string>(query.getAll("cursor"));
            while (page.hasMore) {
                const cursor = page.nextCursor;
                if (!cursor || seen.has(cursor)) {
                    return fail(
                        "Missing or repeated media cursor. The list is incomplete.",
                    );
                }
                seen.add(cursor);
                query.set("cursor", cursor);
                const next = await media<MediaPage>(`/media/mine?${query}`, {
                    apiKey,
                });
                page.items.push(...next.items);
                page.hasMore = next.hasMore;
                page.nextCursor = next.nextCursor;
            }
        }
        if (getOutputMode() === "json") return printResult(page);
        printTable(
            page.items.map((item) => ({
                id: item.id,
                source: item.source,
                expiresAt: item.expiresAt,
                storedAt: item.storedAt,
                canDelete: item.canDelete,
                name: (item.name ?? item.model ?? "").replace(/\p{Cc}/gu, " "),
            })),
        );
        if (page.hasMore && page.nextCursor) {
            printInfo(`Next page: repeat with --cursor ${page.nextCursor}`);
        }
    });

const extend = new Command("extend")
    .description("Renew a file with 15 days or less remaining")
    .argument("<id>", "File ID from media list")
    .requiredOption(
        "--stored-at <timestamp>",
        "Exact storedAt from the same listing",
    )
    .action(async (id, { storedAt }) => {
        const apiKey = requireKey();
        const result = await media<{ expiresAt: string }>(
            `/media/${fileId(id)}/extend`,
            {
                apiKey,
                method: "POST",
                body: { storedAt },
            },
        );
        printResult(result);
    });

const remove = new Command("remove")
    .description(
        "Hide a generation from your library without deleting the file",
    )
    .argument("<id>", "Generated file ID")
    .action(async (id) => {
        const apiKey = requireKey();
        printResult(
            await media<object>(`/media/mine/${fileId(id)}`, {
                apiKey,
                method: "DELETE",
            }),
        );
    });

const destroy = new Command("delete")
    .description(
        "Permanently delete an upload, including its public URL and tags",
    )
    .argument("<id>", "Uploaded file ID")
    .option("--yes", "Confirm permanent deletion")
    .action(async (id, opts) => {
        if (!opts.yes)
            fail(
                "Deleting an upload is permanent. Check its ID and repeat with --yes.",
            );
        const apiKey = requireKey();
        printResult(
            await media<object>(`/media/${fileId(id)}`, {
                apiKey,
                method: "DELETE",
            }),
        );
    });

export const mediaCommand = new Command("media")
    .description("Manage your media library with a user-owned secret key")
    .addCommand(list)
    .addCommand(extend)
    .addCommand(remove)
    .addCommand(destroy);
