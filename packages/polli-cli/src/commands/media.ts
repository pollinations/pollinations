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

type Page = {
    items: {
        id: string;
        storedAt: string;
        expiresAt: string;
        source: string;
        name: string | null;
        model: string | null;
    }[];
    nextCursor: string | null;
};
async function request<T extends object>(
    path: string,
    method = "GET",
    storedAt?: string,
): Promise<T> {
    const res = await fetch(`${MEDIA_URL}/media/${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${requireKey()}`,
            ...(storedAt && { "Content-Type": "application/json" }),
        },
        body: storedAt ? JSON.stringify({ storedAt }) : undefined,
    });
    if (!res.ok) fail(`${res.status} ${res.statusText}: ${await res.text()}`);
    return (await res.json()) as T;
}
function file(id: string) {
    if (!/^[\w-]+$/.test(id)) fail("Use a file ID from polli media list.");
    return id;
}
export const mediaCommand = new Command("media").description(
    "Manage your media library",
);
mediaCommand
    .command("list")
    .description("Show files and expiration dates")
    .option("--cursor <cursor>", "Next page from a previous list")
    .option("--q <text>", "Search names, tags or models")
    .option("--source <source>", "uploaded or generated")
    .option("--type <type>", "image, audio, video or other")
    .action(async (options: Record<string, string>) => {
        const page = await request<Page>(
            `mine?${new URLSearchParams(options)}`,
        );
        if (getOutputMode() === "json") return printResult(page);
        printTable(
            page.items.map(
                ({ id, source, name, model, storedAt, expiresAt }) => ({
                    id,
                    source,
                    file: JSON.stringify(name ?? model ?? ""),
                    storedAt,
                    expiresAt,
                }),
            ),
        );
        if (page.nextCursor)
            printInfo(`Next page: repeat with --cursor ${page.nextCursor}`);
    });
mediaCommand
    .command("extend")
    .description("Renew a file using the storedAt timestamp from list")
    .argument("<id>")
    .argument("<storedAt>")
    .action(async (id: string, storedAt: string) => {
        if (!storedAt) fail("Provide storedAt from polli media list.");
        printResult(await request(`${file(id)}/extend`, "POST", storedAt));
    });
mediaCommand
    .command("delete")
    .description("Permanently delete an upload")
    .argument("<id>")
    .requiredOption("--yes", "Confirm permanent deletion")
    .action(async (id: string) => {
        printResult(await request(file(id), "DELETE"));
    });
mediaCommand
    .command("remove")
    .description("Hide a generated file without deleting shared data")
    .argument("<id>")
    .action(async (id: string) => {
        printResult(await request(`mine/${file(id)}`, "DELETE"));
    });
