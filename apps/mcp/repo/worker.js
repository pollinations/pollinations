import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { REPO_SEARCH_RATE } from "../../../shared/registry/mcp.ts";
import { readResponseText } from "../../../shared/response-bytes.ts";
import { pathForKey } from "./keys.js";

// REPO_SEARCH is a Cloudflare AI Search instance kept in sync with main by
// sync-index.js (.github/workflows/repo-mcp-sync-index.yml).
const REPO = "pollinations/pollinations";
const MAX_LINES = 400;
// The same 10 MiB as sync-index.js, so any file search_code finds can be read.
const MAX_FILE_BYTES = 10 * 1024 * 1024;

const json = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
});

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");
const fileUrl = (path, ref) =>
    `https://github.com/${REPO}/blob/${ref}/${encodePath(path)}`;

const toFolder = (path) => path.replace(/^\/+|\/+$/g, "");

// Files under `folder` and its subfolders. AI Search stores each file's folder
// with a trailing slash, and "0" is the character after "/".
const inFolder = (folder) => ({
    folder: { $gte: `${folder}/`, $lt: `${folder}0` },
});

// AI Search filters on the first 64 UTF-8 bytes of a folder, slash included.
const fitsFilter = (path) =>
    new TextEncoder().encode(`${toFolder(path)}/`).length <= 64;

async function searchCode({ query, limit, path }, env) {
    const folder = path && toFolder(path);
    const { chunks } = await env.REPO_SEARCH.search({
        query,
        ai_search_options: {
            retrieval: {
                retrieval_type: "hybrid",
                max_num_results: limit,
                ...(folder && { filters: inFolder(folder) }),
            },
            // Reranking keeps ordering the retrieved candidates. Its default
            // 0.4 cutoff dropped every candidate for short or keyword-heavy
            // queries about code; a zero cutoff keeps low-scoring candidates
            // eligible. The retrieval threshold and folder filter still apply,
            // so a search can return fewer than `limit` results, or none.
            reranking: { enabled: true, match_threshold: 0 },
        },
    });
    return {
        results: chunks.map(({ score, text, item }) => ({
            path: pathForKey(item.key),
            score: Math.round(score * 1000) / 1000,
            // The commit the file was indexed from, so the link shows this exact
            // text even after the file changed or was deleted on main.
            revision: item.metadata?.commit_sha,
            url: fileUrl(
                pathForKey(item.key),
                item.metadata?.commit_sha ?? "main",
            ),
            content: text,
        })),
    };
}

async function readFile({ path, startLine, endLine }) {
    const response = await fetch(
        `https://raw.githubusercontent.com/${REPO}/main/${encodePath(path)}`,
    );
    if (response.status === 404)
        throw new Error(`${path} does not exist on main.`);
    if (!response.ok)
        throw new Error(`GitHub returned HTTP ${response.status} for ${path}.`);
    // Cap the bytes actually read, not the decoded string length: one emoji is
    // four bytes but two UTF-16 units, and the whole body must not be buffered.
    let text;
    try {
        text = await readResponseText(
            response,
            MAX_FILE_BYTES,
            () => new Error(`${path} is larger than 10 MiB.`),
        );
    } finally {
        await response.body?.cancel();
    }
    // An empty file has no lines, not one empty line.
    const lines = text === "" ? [] : text.split("\n");
    // A final newline ends the last line; it does not start another one.
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    if (startLine > lines.length)
        throw new Error(
            `startLine ${startLine} is past the end of ${path} (${lines.length} lines).`,
        );
    if (endLine !== undefined && endLine < startLine)
        throw new Error("endLine must not be before startLine.");
    const end = Math.min(
        endLine ?? Number.POSITIVE_INFINITY,
        startLine + MAX_LINES - 1,
        lines.length,
    );
    return {
        path,
        startLine,
        endLine: end,
        totalLines: lines.length,
        url: `${fileUrl(path, "main")}#L${startLine}-L${end}`,
        content: lines.slice(startLine - 1, end).join("\n"),
    };
}

// A repository path: no leading slash, no empty, "." or ".." segments.
const repoPath = z
    .string()
    .min(1)
    .max(300)
    .refine(
        (path) =>
            path
                .split("/")
                .every((part) => part && part !== "." && part !== ".."),
        "Use a path relative to the repository root, such as gen.pollinations.ai/src/index.ts.",
    );

function buildServer(env, reportUsage) {
    const server = new McpServer({ name: "repo-mcp", version: "0.1.0" });
    const annotations = {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
    };
    server.registerTool(
        "search_code",
        {
            // No literal example queries here: this file is indexed too, and an
            // example question would find this description.
            description:
                "Search the pollinations/pollinations repository on main: code, docs, configs and agent guidance. " +
                "Matches plain-language questions as well as exact function, file and config names. " +
                "Set path to search one folder when you know the area; it keeps tests and other services out of the results. " +
                "Returns up to `limit` matching passages with their file path and a GitHub link. Use read_file to see more of a file.",
            inputSchema: z.object({
                query: z.string().min(1).max(2000),
                limit: z.number().int().min(1).max(10).default(5),
                path: z
                    .string()
                    .refine(
                        fitsFilter,
                        "Use a folder of at most 63 bytes, such as enter.pollinations.ai/src.",
                    )
                    .optional()
                    .describe(
                        "Only search this folder and its subfolders, e.g. enter.pollinations.ai/src or apps/discord-bots/polli.",
                    ),
            }),
            annotations,
        },
        async (args) => {
            const result = await searchCode(args, env);
            // Production deploys this Worker before Gen, and Gen without
            // price multipliers bills a receipt's cost as its price. Report
            // REPO_SEARCH_COST only once Gen with multipliers is in
            // production. Reading files costs nothing.
            reportUsage({
                cost: 0,
                tool: "search_code",
                status: 200,
                adjustmentId: REPO_SEARCH_RATE,
                adjustmentUnits: 1,
            });
            return json(result);
        },
    );
    server.registerTool(
        "read_file",
        {
            description: `Read lines of a file in pollinations/pollinations on main, at most ${MAX_LINES} lines per call. Line numbers start at 1.`,
            inputSchema: z.object({
                path: repoPath,
                startLine: z.number().int().min(1).default(1),
                endLine: z.number().int().min(1).optional(),
            }),
            annotations,
        },
        async (args) => json(await readFile(args)),
    );
    return server;
}

// Private service binding only. Gen owns caller auth and rate limits, and
// debits the caller from the usage receipt headers.
export default {
    async fetch(request, env) {
        if (new URL(request.url).pathname !== "/")
            return new Response("Not found", { status: 404 });
        let usage;
        const response = await createMcpHandler(
            () =>
                buildServer(env, (reported) => {
                    usage = reported;
                }),
            { legacy: "stateless" },
        ).fetch(request);
        // The receipt is known only once the tool has finished.
        const body = await response.arrayBuffer();
        return withMcpUsageHeaders(new Response(body, response), usage);
    },
};
