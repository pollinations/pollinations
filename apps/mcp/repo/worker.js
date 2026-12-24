import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { REPO_SEARCH_RATE } from "../../../shared/registry/mcp.ts";
import { readResponseText } from "../../../shared/response-bytes.ts";
import { GITHUB_ITEM, pathForKey } from "./keys.js";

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

// Issues and PRs are indexed as issues/<n>.md and pulls/<n>.md (sync-index.js).
const ITEM_FOLDERS = { issue: "issues/", pr: "pulls/" };

// Filters apply before retrieval, so issues and PRs never crowd code out of
// the `limit` results, and code never crowds out issues.
function filtersFor(kind, path) {
    if (kind !== "code") return { folder: ITEM_FOLDERS[kind] };
    if (path) return inFolder(toFolder(path));
    return { folder: { $nin: Object.values(ITEM_FOLDERS) } };
}

const SHA = /^[0-9a-f]{40}$/;
// Line numbers are looked up only in files up to this size, and only while
// GitHub answers quickly; otherwise the hit links to the whole file.
const MAX_LOCATE_BYTES = 1024 * 1024;
const LOCATE_TIMEOUT_MS = 2000;

// 1-based line range of `chunk` inside `raw`, or null when it is not found.
// Falls back to a whitespace-insensitive match, so CRLF and re-flowed chunks
// still resolve.
export function locateChunk(raw, chunk) {
    const text = chunk.trim();
    if (!text) return null;
    let start = raw.indexOf(text);
    let end = start + text.length - 1;
    if (start < 0) {
        const offsets = [];
        let squeezed = "";
        for (let i = 0; i < raw.length; i++) {
            if (/\s/.test(raw[i])) continue;
            squeezed += raw[i];
            offsets.push(i);
        }
        const needle = text.replace(/\s+/g, "");
        const at = needle ? squeezed.indexOf(needle) : -1;
        if (at < 0) return null;
        start = offsets[at];
        end = offsets[at + needle.length - 1];
    }
    const lineAt = (offset) => raw.slice(0, offset).split("\n").length;
    return { startLine: lineAt(start), endLine: lineAt(end) };
}

// A code passage, with its line range when the indexed revision's file can be
// read. `files` shares one fetch per file between passages of a search.
async function codeHit({ path, score, revision, content }, files) {
    let lines = null;
    if (SHA.test(revision ?? "")) {
        const key = `${revision}|${path}`;
        if (!files.has(key))
            files.set(
                key,
                fetchText(
                    path,
                    revision,
                    MAX_LOCATE_BYTES,
                    AbortSignal.timeout(LOCATE_TIMEOUT_MS),
                ).catch(() => null),
            );
        const raw = await files.get(key);
        lines = raw && locateChunk(raw, content);
    }
    const anchor = lines ? `#L${lines.startLine}-L${lines.endLine}` : "";
    return {
        path,
        score,
        revision,
        ...lines,
        url: fileUrl(path, revision ?? "main") + anchor,
        content,
    };
}

// An issue or PR passage. Its state is as of the last index sync.
function githubHit({ path, score, metadata, content }) {
    const [, folder, number] = path.match(GITHUB_ITEM);
    const pr = folder === "pulls";
    const closedAt = metadata?.closed_at;
    return {
        kind: pr ? "pr" : "issue",
        number: Number(number),
        title: metadata?.title,
        state: metadata?.state,
        ...(closedAt && {
            [metadata.state === "merged" ? "mergedAt" : "closedAt"]: closedAt,
        }),
        url: `https://github.com/${REPO}/${pr ? "pull" : "issues"}/${number}`,
        score,
        snippet: content,
    };
}

async function searchCode({ query, limit, path, kind }, env) {
    const { chunks } = await env.REPO_SEARCH.search({
        query,
        ai_search_options: {
            retrieval: {
                retrieval_type: "hybrid",
                max_num_results: limit,
                filters: filtersFor(kind, path),
            },
            // Reranking keeps ordering the retrieved candidates. Its default
            // 0.4 cutoff dropped every candidate for short or keyword-heavy
            // queries about code; a zero cutoff keeps low-scoring candidates
            // eligible. The retrieval threshold and folder filter still apply,
            // so a search can return fewer than `limit` results, or none.
            reranking: { enabled: true, match_threshold: 0 },
        },
    });
    const files = new Map();
    return {
        results: await Promise.all(
            chunks.map(({ score, text, item }) => {
                const hit = {
                    path: pathForKey(item.key),
                    score: Math.round(score * 1000) / 1000,
                    // The commit the file was indexed from, so the link shows
                    // this exact text even after the file changed on main.
                    revision: item.metadata?.commit_sha,
                    metadata: item.metadata,
                    content: text,
                };
                return GITHUB_ITEM.test(hit.path)
                    ? githubHit(hit)
                    : codeHit(hit, files);
            }),
        ),
    };
}

async function fetchText(path, ref, maxBytes, signal) {
    const url = `https://raw.githubusercontent.com/${REPO}/${ref}/${encodePath(path)}`;
    const response = await fetch(url, signal && { signal });
    if (response.status === 404)
        throw new Error(`${path} does not exist on ${ref}.`);
    if (!response.ok)
        throw new Error(`GitHub returned HTTP ${response.status} for ${path}.`);
    // Cap the bytes actually read, not the decoded string length: one emoji is
    // four bytes but two UTF-16 units, and the whole body must not be buffered.
    try {
        return await readResponseText(
            response,
            maxBytes,
            () =>
                new Error(
                    `${path} is larger than ${maxBytes / 1024 / 1024} MiB.`,
                ),
        );
    } finally {
        await response.body?.cancel();
    }
}

async function readFile({ path, startLine, endLine }) {
    const text = await fetchText(path, "main", MAX_FILE_BYTES);
    const lines = text.split("\n");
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
                "Returns up to `limit` matching passages with their file path, line range (startLine, endLine) when found, and a permalink to the indexed revision. Use read_file to see more of a file. " +
                "Set kind to issue to search GitHub issues (open and closed), or to pr to search pull requests (open, or merged in the last 90 days); path is ignored then. " +
                "Issue and PR hits have kind, number, title, state (open, closed or merged), closedAt or mergedAt, url and a snippet. " +
                "Their state comes from an index updated about every 6 hours: check the issue or PR on GitHub before saying it is open, fixed or merged right now.",
            inputSchema: z.object({
                query: z.string().min(1).max(2000),
                kind: z.enum(["code", "issue", "pr"]).default("code"),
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
