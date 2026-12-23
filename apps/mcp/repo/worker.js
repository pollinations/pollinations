import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { REPO_SEARCH_RATE } from "../../../shared/registry/mcp.ts";
import { readResponseText } from "../../../shared/response-bytes.ts";
import { GITHUB_ITEM, pathForKey } from "./keys.js";

// REPO_SEARCH is a Cloudflare AI Search instance kept in sync with main by
// sync-index.js (.github/workflows/repo-mcp-sync-index.yml).
const REPO = "pollinations/pollinations";
const MAX_LINES = 800;
// The same 10 MiB as sync-index.js, so any file search_code finds can be read.
const MAX_FILE_BYTES = 10 * 1024 * 1024;
// Limits of the old local-clone tools (ripgrep over a shallow clone), kept as
// they were: 100 matches of 300 characters, 300 listed paths, tree depth 4.
const MAX_MATCHES = 100;
const MAX_LINE_CHARS = 300;
const MAX_LIST_ENTRIES = 300;
const MAX_TREE_DEPTH = 4;
const MAX_CONTEXT_LINES = 10;
// The Worker has no clone, so grep reads files over HTTP: bounded in count,
// size and parallelism. ponytail: a clone-backed grep scans everything; add
// a Container or an indexed trigram scan if narrowing by path stops sufficing.
const MAX_GREP_FILES = 400;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const GREP_CONCURRENCY = 10;
// A JS RegExp is not linear-time like ripgrep: refuse a quantified group that
// itself holds a quantifier, or a backreference, and test only a line's start.
const REDOS = /\([^)]*[+*{][^)]*\)[+*{]|\\[1-9]/;
const MAX_LINE_SCAN_CHARS = 2000;
const GITHUB_API = `https://api.github.com/repos/${REPO}`;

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

const SHA = /^[0-9a-f]{40}$/;
const RRF_K = 60;
const TEST_PATH =
    /(^|\/)(tests?|__tests__|e2e|specs?)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;

// Reciprocal rank fusion of ranked chunk lists, de-duplicated by path + chunk.
// A fused chunk keeps its best original score.
export function fuse(lists) {
    const fused = new Map();
    for (const list of lists)
        for (const [rank, hit] of list.entries()) {
            const key = `${hit.path}|${hit.content}`;
            const seen = fused.get(key);
            const rrf = 1 / (RRF_K + rank + 1);
            if (seen) {
                seen.rrf += rrf;
                seen.score = Math.max(seen.score, hit.score);
            } else fused.set(key, { ...hit, rrf });
        }
    return [...fused.values()].sort((a, b) => b.rrf - a.rrf);
}

// Moves test files below the other hits, keeping each group's order.
export const demoteTests = (hits) => [
    ...hits.filter((hit) => !TEST_PATH.test(hit.path)),
    ...hits.filter((hit) => TEST_PATH.test(hit.path)),
];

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

const LANGUAGES = {
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "javascript",
    ts: "typescript",
    tsx: "typescript",
    py: "python",
    md: "markdown",
    json: "json",
    jsonc: "json",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    sh: "shell",
    css: "css",
    html: "html",
    sql: "sql",
    go: "go",
    rs: "rust",
};
const language = (path) => LANGUAGES[path.split(".").pop().toLowerCase()];
// The part of the repository a file belongs to: `apps/<name>` and similar
// containers keep two segments, everything else its top folder.
const AREA_CONTAINERS = new Set(["apps", "packages", "operations", "shared"]);
const area = (path) => {
    const [first, second] = path.split("/");
    if (second === undefined) return "(repo root)";
    return AREA_CONTAINERS.has(first) ? `${first}/${second}` : first;
};

async function searchOnce(query, folder, limit, env) {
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
    return chunks.map(({ score, text, item }) => ({
        path: pathForKey(item.key),
        score: Math.round(score * 1000) / 1000,
        // The commit the file was indexed from, so the link shows this exact
        // text even after the file changed or was deleted on main.
        revision: item.metadata?.commit_sha,
        metadata: item.metadata,
        content: text,
    }));
}

// Issue and PR documents live under these pseudo folders (see sync-index.js).
const KIND_FOLDERS = { issue: ["issues"], pr: ["pulls"] };

// A hit on an indexed issue or PR: no line numbers; state is as of the last sync.
function githubHit({ path, metadata, content, score }) {
    const [, folder, number] = path.match(GITHUB_ITEM);
    const kind = folder === "issues" ? "issue" : "pr";
    const closedAt = metadata?.closed_at;
    return {
        kind,
        number: Number(number),
        title: metadata?.title,
        state: metadata?.state,
        url: `https://github.com/${REPO}/${kind === "pr" ? "pull" : "issues"}/${number}`,
        ...(closedAt &&
            (metadata?.state === "merged"
                ? { mergedAt: closedAt }
                : { closedAt })),
        score,
        snippet: content,
    };
}

// Identical queries within five minutes are answered from this isolate's
// memory and are not billed. ponytail: per-isolate, so a repeat on another
// isolate searches (and bills) again.
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 256;
// Keyed by the search binding, so each binding has its own cache.
const caches = new WeakMap();

async function searchCode(args, env) {
    if (!caches.has(env.REPO_SEARCH)) caches.set(env.REPO_SEARCH, new Map());
    const cache = caches.get(env.REPO_SEARCH);
    const key = JSON.stringify(args);
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return { ...hit.value, searches: 0 };
    const value = await searchUncached(args, env);
    cache.delete(key);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
    return value;
}

// One search per query and folder; every search run is billed.
async function searchUncached(
    { query, queries, limit, path, paths, includeTests, kind = "code" },
    env,
) {
    // Issue and PR searches use their own folder; paths describe code.
    const folders = KIND_FOLDERS[kind] ?? [
        ...new Set([path, ...(paths ?? [])].filter(Boolean).map(toFolder)),
    ];
    const runs = [...new Set(queries ?? [query])].flatMap((q) =>
        (folders.length ? folders : [undefined]).map((folder) => [q, folder]),
    );
    const lists = await Promise.all(
        runs.map(([q, folder]) => searchOnce(q, folder, limit, env)),
    );
    // Code searches leave out issues and PRs; the folder filter cannot exclude them.
    const fused = fuse(lists).filter((hit) => {
        const folder = hit.path.match(GITHUB_ITEM)?.[1];
        return (
            kind === "all" || (KIND_FOLDERS[kind]?.[0] ?? undefined) === folder
        );
    });
    const hits = (includeTests ? fused : demoteTests(fused)).slice(0, limit);
    const raws = new Map();
    const results = await Promise.all(
        hits.map(async ({ rrf, ...hit }) => {
            if (GITHUB_ITEM.test(hit.path)) return githubHit(hit);
            const sha = SHA.test(hit.revision ?? "") ? hit.revision : undefined;
            let lines;
            if (sha) {
                const key = `${sha}|${hit.path}`;
                if (!raws.has(key))
                    raws.set(
                        key,
                        fetchText(hit.path, MAX_FILE_BYTES, sha).catch(
                            () => null,
                        ),
                    );
                const raw = await raws.get(key);
                lines = raw === null ? null : locateChunk(raw, hit.content);
            }
            const anchor = lines
                ? `#L${lines.startLine}-L${lines.endLine}`
                : "";
            return {
                path: hit.path,
                language: language(hit.path),
                area: area(hit.path),
                score: hit.score,
                revision: hit.revision,
                ...(lines ?? {}),
                url: fileUrl(hit.path, hit.revision ?? "main") + anchor,
                content: hit.content,
            };
        }),
    );
    return { results, searches: runs.length };
}

async function fetchText(path, maxBytes = MAX_FILE_BYTES, ref = "main") {
    const response = await fetch(
        `https://raw.githubusercontent.com/${REPO}/${ref}/${encodePath(path)}`,
    );
    if (response.status === 404)
        throw new Error(`${path} does not exist at ${ref}.`);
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

async function readFile({ path, startLine, endLine, ref }) {
    const text = await fetchText(path, MAX_FILE_BYTES, ref);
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
        url: `${fileUrl(path, ref)}#L${startLine}-L${end}`,
        content: lines.slice(startLine - 1, end).join("\n"),
    };
}

// A GitHub API read of main. Edge-cached for five minutes so the Worker stays
// well inside the unauthenticated API limits.
async function github(path) {
    const response = await fetch(`${GITHUB_API}${path}`, {
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "pollinations-repo-mcp",
        },
        cf: { cacheTtl: 300, cacheEverything: true },
    });
    if (!response.ok)
        throw new Error(`GitHub returned HTTP ${response.status} for ${path}.`);
    return response.json();
}

// Every file tracked on main, the equivalent of `git ls-files`.
async function trackedFiles() {
    const { tree, truncated } = await github("/git/trees/main?recursive=1");
    return {
        files: tree.filter(({ type }) => type === "blob"),
        truncated,
    };
}

// ls-files-style glob: `*` stays inside a path segment, `**` crosses them, and
// a glob with no slash matches the file name at any depth.
function globMatcher(glob) {
    const source = glob
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "\0")
        .replace(/\*/g, "[^/]*")
        .replace(/\0/g, ".*")
        .replace(/\?/g, "[^/]");
    const regex = new RegExp(`^${source}$`);
    return glob.includes("/")
        ? (path) => regex.test(path)
        : (path) => regex.test(path.slice(path.lastIndexOf("/") + 1));
}

function selectFiles(files, { path, glob }) {
    const folder = path && toFolder(path);
    const matchesGlob = glob && globMatcher(glob);
    return files.filter(
        ({ path: file }) =>
            (!folder || file === folder || file.startsWith(`${folder}/`)) &&
            (!matchesGlob || matchesGlob(file)),
    );
}

async function listFiles({ path, glob, limit }) {
    const { files, truncated } = await trackedFiles();
    const matched = selectFiles(files, { path, glob });
    return {
        path: path ? toFolder(path) : "(repo root)",
        fileCount: matched.length,
        files: matched.slice(0, limit).map((file) => file.path),
        truncated: matched.length > limit || truncated,
    };
}

async function tree({ path, depth }) {
    const { files, truncated } = await trackedFiles();
    const folder = path ? toFolder(path) : "";
    const entries = new Set();
    for (const { path: file } of files) {
        if (folder && !file.startsWith(`${folder}/`)) continue;
        const parts = (folder ? file.slice(folder.length + 1) : file).split(
            "/",
        );
        for (let level = 0; level < Math.min(depth, parts.length); level++) {
            entries.add(
                parts.slice(0, level + 1).join("/") +
                    (level + 1 < parts.length ? "/" : ""),
            );
        }
    }
    const sorted = [...entries].sort();
    return {
        path: folder || "(repo root)",
        depth,
        entries: sorted.slice(0, MAX_LIST_ENTRIES),
        truncated: sorted.length > MAX_LIST_ENTRIES || truncated,
    };
}

async function status() {
    const [commit, { files, truncated }] = await Promise.all([
        github("/commits/main"),
        trackedFiles(),
    ]);
    return {
        commit: commit.sha,
        shortCommit: commit.sha.slice(0, 8),
        committedAt: commit.commit.committer.date,
        subject: commit.commit.message.split("\n")[0],
        fileCount: files.length,
        truncated,
        note: "Latest commit on main. The search index is synced from main by a workflow and can lag it; each search_code result carries the revision it was indexed from.",
    };
}

async function grep({
    pattern,
    path,
    glob,
    caseSensitive,
    literal,
    contextLines,
    maxResults,
}) {
    if (!literal && REDOS.test(pattern))
        throw new Error(
            "Pattern has a repeated group or a backreference, which can run for a very long time. Rewrite it without nesting quantifiers, or set literal.",
        );
    const source = literal
        ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        : pattern;
    let regex;
    try {
        regex = new RegExp(source, caseSensitive ? "" : "i");
    } catch (error) {
        throw new Error(`Invalid pattern: ${error.message}`);
    }
    const { files } = await trackedFiles();
    const selected = selectFiles(files, { path, glob });
    const candidates = selected.filter(
        ({ size }) => size <= MAX_GREP_FILE_BYTES,
    );
    const tooLarge = selected.length - candidates.length;
    const scan = candidates.slice(0, MAX_GREP_FILES);
    const matches = [];
    let skipped = 0;
    let next = 0;
    // Workers share the scan; each takes the next file until the matches are
    // full. Matches are ordered by file, so a full list stops later files.
    const results = new Array(scan.length);
    const worker = async () => {
        while (next < scan.length) {
            const index = next++;
            try {
                results[index] = (
                    await fetchText(scan[index].path, MAX_GREP_FILE_BYTES)
                ).split("\n");
            } catch {
                skipped++;
            }
        }
    };
    await Promise.all(Array.from({ length: GREP_CONCURRENCY }, () => worker()));
    for (const [index, lines] of results.entries()) {
        if (!lines) continue;
        for (const [number, line] of lines.entries()) {
            if (matches.length >= maxResults) break;
            if (!regex.test(line.slice(0, MAX_LINE_SCAN_CHARS))) continue;
            matches.push({
                file: scan[index].path,
                line: number + 1,
                text: line.slice(0, MAX_LINE_CHARS),
                ...(contextLines && {
                    before: lines
                        .slice(Math.max(0, number - contextLines), number)
                        .map((text) => text.slice(0, MAX_LINE_CHARS)),
                    after: lines
                        .slice(number + 1, number + 1 + contextLines)
                        .map((text) => text.slice(0, MAX_LINE_CHARS)),
                }),
            });
        }
    }
    return {
        pattern,
        matchCount: matches.length,
        matches,
        truncated: matches.length >= maxResults,
        filesScanned: scan.length - skipped,
        filesSkipped: skipped,
        // Over the file cap, later files were not read.
        scanLimited: candidates.length > MAX_GREP_FILES,
        ...(tooLarge && { filesTooLarge: tooLarge }),
        ...((candidates.length > MAX_GREP_FILES || tooLarge) && {
            warning: `INCOMPLETE: ${[
                candidates.length > MAX_GREP_FILES &&
                    `only the first ${MAX_GREP_FILES} of ${candidates.length} files were scanned`,
                tooLarge && `${tooLarge} files over 1 MiB were not scanned`,
            ]
                .filter(Boolean)
                .join(
                    " and ",
                )}. No match here does not mean the text is absent. Repeat with a narrower path or glob.`,
        }),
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

const repoFolder = z
    .string()
    .max(300)
    .refine(
        (path) =>
            toFolder(path)
                .split("/")
                .every((part) => part !== "." && part !== ".."),
        "Use a folder relative to the repository root, such as enter.pollinations.ai/src.",
    );

const searchFolder = z
    .string()
    .refine(
        fitsFilter,
        "Use a folder of at most 63 bytes, such as enter.pollinations.ai/src.",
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
                "Pass `queries` (up to 3 phrasings of one question) to fuse their rankings. Test files rank below other hits unless include_tests is true. " +
                "Returns up to `limit` matching passages with their file path, line range (startLine, endLine) and a permalink at the indexed revision. Use read_file to see more of a file. " +
                "Set kind to issue or pr to search GitHub issues (open and closed) or pull requests merged in the last 90 days instead of code, or all for both; path is ignored then. " +
                "Issue and PR hits have kind, number, title, state, url, closedAt or mergedAt and a snippet, but no line numbers. " +
                "Their state is as of the last index sync and can lag GitHub: for whether something is fixed or open right now, check the issue or PR live after finding it.",
            inputSchema: z
                .object({
                    query: z.string().min(1).max(2000).optional(),
                    queries: z
                        .array(z.string().min(1).max(2000))
                        .min(1)
                        .max(3)
                        .optional(),
                    include_tests: z.boolean().default(false),
                    kind: z
                        .enum(["code", "issue", "pr", "all"])
                        .default("code"),
                    paths: z
                        .array(searchFolder)
                        .max(3)
                        .optional()
                        .describe(
                            "Several folders to search; combined with path.",
                        ),
                    limit: z.number().int().min(1).max(10).default(5),
                    path: searchFolder
                        .optional()
                        .describe(
                            "Only search this folder and its subfolders, e.g. enter.pollinations.ai/src or apps/discord-bots/polli.",
                        ),
                })
                .refine(
                    (args) => args.query || args.queries,
                    "Provide query or queries.",
                ),
            annotations,
        },
        async ({ include_tests: includeTests, ...args }) => {
            const { results, searches } = await searchCode(
                { ...args, includeTests },
                env,
            );
            // Production deploys this Worker before Gen, and Gen without
            // price multipliers bills a receipt's cost as its price. Report
            // REPO_SEARCH_COST only once Gen with multipliers is in
            // production. Reading files costs nothing.
            reportUsage({
                cost: 0,
                tool: "search_code",
                status: 200,
                adjustmentId: REPO_SEARCH_RATE,
                adjustmentUnits: searches,
            });
            return json({
                results,
                ...(!results.length && {
                    hint: "No matches. Try the grep tool with a looser pattern, or the tree tool to explore.",
                }),
            });
        },
    );
    server.registerTool(
        "read_file",
        {
            description: `Read lines of a file in pollinations/pollinations at ref (main by default, or a 40-character commit hash such as a search_code revision), at most ${MAX_LINES} lines per call. Line numbers start at 1. Returns a permalink at that ref.`,
            inputSchema: z.object({
                path: repoPath,
                startLine: z.number().int().min(1).default(1),
                endLine: z.number().int().min(1).optional(),
                ref: z
                    .string()
                    .regex(
                        /^([0-9a-f]{40}|main)$/,
                        "Use main or a 40-character commit hash.",
                    )
                    .default("main"),
            }),
            annotations,
        },
        async (args) => json(await readFile(args)),
    );
    server.registerTool(
        "grep",
        {
            description: `Exact or regex search (case-insensitive by default) over the file contents of pollinations/pollinations on main, line by line. Use it for exact names and strings that search_code ranks poorly. It reads at most ${MAX_GREP_FILES} files of up to 1 MiB, so always set path and/or glob (a glob without a slash matches file names, such as *.ts) to the area. When the result has a warning or scanLimited, it is incomplete: an empty result is not an answer, narrow and repeat. Patterns with nested quantifiers or backreferences are refused. Up to ${MAX_MATCHES} matches.`,
            inputSchema: z.object({
                pattern: z.string().min(1).max(500),
                path: repoFolder.optional(),
                glob: z.string().min(1).max(200).optional(),
                caseSensitive: z.boolean().default(false),
                literal: z
                    .boolean()
                    .default(false)
                    .describe("Treat pattern as plain text, not a regex."),
                contextLines: z
                    .number()
                    .int()
                    .min(0)
                    .max(MAX_CONTEXT_LINES)
                    .default(0),
                maxResults: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_MATCHES)
                    .default(50),
            }),
            annotations,
        },
        async (args) => json(await grep(args)),
    );
    server.registerTool(
        "list_files",
        {
            description: `List files tracked on main in pollinations/pollinations, optionally under a folder and matching a glob (a glob without a slash matches file names at any depth). At most ${MAX_LIST_ENTRIES} paths.`,
            inputSchema: z.object({
                path: repoFolder.optional(),
                glob: z.string().min(1).max(200).optional(),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_LIST_ENTRIES)
                    .default(50),
            }),
            annotations,
        },
        async (args) => json(await listFiles(args)),
    );
    server.registerTool(
        "tree",
        {
            description: `Folder layout of pollinations/pollinations on main under a path, to \`depth\` levels (1 to ${MAX_TREE_DEPTH}): a map before drilling in. Folders end in a slash.`,
            inputSchema: z.object({
                path: repoFolder.optional(),
                depth: z.number().int().min(1).max(MAX_TREE_DEPTH).default(2),
            }),
            annotations,
        },
        async (args) => json(await tree(args)),
    );
    server.registerTool(
        "status",
        {
            description:
                "The current commit of main in pollinations/pollinations (hash, date, subject) and the number of tracked files: the freshness of read_file, grep and list_files. search_code can lag main; its results show their own revision.",
            inputSchema: z.object({}),
            annotations,
        },
        async () => json(await status()),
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
