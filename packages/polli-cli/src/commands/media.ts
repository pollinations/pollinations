import { Command, Option } from "commander";
import { media } from "../lib/api.js";
import { MEDIA_URL } from "../lib/config.js";
import { numberOption } from "../lib/number-option.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printTable,
} from "../lib/output.js";

interface Page {
    items: {
        id: string;
        source: string;
        storedAt: string;
        expiresAt: string;
        name: string | null;
        model: string | null;
    }[];
    hasMore: boolean;
    nextCursor: string | null;
}

// Accept the URL printed by polli upload, but only ever send the key to MEDIA_URL.
function mediaId(value: string): string {
    const id = value.startsWith(`${MEDIA_URL}/`)
        ? value.slice(MEDIA_URL.length + 1)
        : value;
    if (!/^[\w.-]+$/.test(id) || id === "." || id === "..") {
        fail(
            "Use a media ID from polli media list or the URL from polli upload.",
        );
    }
    return id;
}

const list = (params: URLSearchParams) => media<Page>(`/media/mine?${params}`);

export const mediaCommand = new Command("media").description(
    "Manage uploads and generated files in your private library",
);

mediaCommand
    .command("list")
    .description("List one page of files, newest first")
    .option("--limit <n>", "Page size (1-25)", "20")
    .option("--cursor <cursor>", "Continue from nextCursor")
    .option("--search <text>", "Match a filename, tag or model")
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
    .action(async ({ limit, cursor, search, source, type }) => {
        const params = new URLSearchParams({
            limit: String(numberOption("--limit", limit, 1, 25, true)),
        });
        if (cursor) params.set("cursor", cursor);
        if (search) params.set("q", search);
        if (source) params.set("source", source);
        if (type) params.set("type", type);
        const page = await list(params);
        if (getOutputMode() === "json") return printResult(page);
        printTable(
            page.items.map(({ id, source, expiresAt, name, model }) => ({
                id,
                source,
                expiresAt,
                name: name ?? model ?? "",
            })),
        );
        if (page.hasMore && page.nextCursor)
            printInfo(`Next page: --cursor ${page.nextCursor}`);
    });

// A page can be empty even when more results follow. Never fetch the
// public file itself: doing that can refresh its storage lifetime.
async function findStoredAt(id: string) {
    const params = new URLSearchParams({ limit: "25" });
    for (;;) {
        const page = await list(params);
        const file = page.items.find((item) => item.id === id);
        if (file) return file.storedAt;
        if (!page.hasMore || !page.nextCursor)
            return fail("File not found in your media library.");
        params.set("cursor", page.nextCursor);
    }
}

mediaCommand
    .command("extend")
    .description(
        "Renew a file in its last 15 days and show its confirmed expiry",
    )
    .argument("<id>", "Media ID or URL", mediaId)
    .option(
        "--stored-at <timestamp>",
        "Use storedAt from list --json instead of looking it up",
    )
    .action(async (id, opts) => {
        const storedAt = opts.storedAt ?? (await findStoredAt(id));
        printResult(
            await media<{ expiresAt: string }>(`/media/${id}/extend`, {
                method: "POST",
                body: { storedAt },
            }),
        );
    });

for (const [action, path, description] of [
    [
        "delete",
        "/media",
        "Permanently delete an upload and break its public link",
    ],
    [
        "hide",
        "/media/mine",
        "Remove a generated file from your list only. Its link stays public",
    ],
]) {
    mediaCommand
        .command(action)
        .description(description)
        .argument("<id>", "Media ID or URL", mediaId)
        .option("--yes", "Confirm this operation")
        .action(async (id, opts) => {
            if (!opts.yes) fail(`${description}. Pass --yes to confirm.`);
            printResult(
                await media<{ id: string }>(`${path}/${id}`, {
                    method: "DELETE",
                }),
            );
        });
}
