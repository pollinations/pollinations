// Local-clone code intelligence: ripgrep/git/file reads plus CodeGraph symbol
// queries over a shallow clone of the repository. Port of the old Polli's
// local_repo.py + code_graph.py + the local actions of the code_search tool.
// The semantic half lives in the `repo` MCP, which the hosted agent calls.
//
// Every model-supplied path is resolved and must stay inside the clone; every
// subprocess is argv-based with a timeout (no shell). `run(cmd, args,
// {cwd, timeout})` is injected: it resolves {code, stdout, stderr} (timeout in
// ms) and rejects on timeout or spawn failure.

import fs from "node:fs/promises";
import path from "node:path";

// Bound every response so a broad query can't blow up the model's context.
const MAX_MATCHES = 100;
const MAX_LINE_CHARS = 300;
const MAX_FILE_LINES = 800;
const MAX_LIST_ENTRIES = 300;
const COMMAND_TIMEOUT_MS = 30_000;
const CLONE_TIMEOUT_MS = 300_000;
const GRAPH_TIMEOUT_MS = 60_000;
const GRAPH_SYNC_TIMEOUT_MS = 300_000;
const MAX_RESULTS = 50;
const MAX_IMPACT_DEPTH = 4;

const APP_DIR = import.meta.dirname;
const API_HELPER = path.join(APP_DIR, "code-graph-api.cjs");
const shimOf = (appDir) =>
    path.join(
        appDir,
        "node_modules",
        "@colbymchenry",
        "codegraph",
        "npm-shim.js",
    );

export class RepoError extends Error {}

const clamp = (value, fallback, min, max) => {
    const n = Math.trunc(Number(value ?? fallback));
    return Math.max(min, Math.min(Number.isFinite(n) ? n : fallback, max));
};
const posix = (p) => p.split(path.sep).join("/");
const isDir = (p) =>
    fs.stat(p).then(
        (s) => s.isDirectory(),
        () => false,
    );
const isFile = (p) =>
    fs.stat(p).then(
        (s) => s.isFile(),
        () => false,
    );

/** One subprocess call; timeouts and spawn failures become RepoErrors. */
async function exec(run, cmd, args, cwd, timeout, label = "Command") {
    try {
        const r = await run(cmd, args, { cwd, timeout });
        return {
            code: r.code ?? 0,
            stdout: r.stdout ?? "",
            stderr: r.stderr ?? "",
        };
    } catch (error) {
        const timedOut =
            error?.killed || error?.timedOut || error?.code === "ETIMEDOUT";
        throw new RepoError(
            timedOut
                ? `${label} timed out after ${timeout / 1000}s`
                : String(error?.message ?? error),
        );
    }
}

function repoOps({ repoDir, run, appDir = APP_DIR }) {
    const root = path.resolve(repoDir);
    const git = (args) => exec(run, "git", args, root, COMMAND_TIMEOUT_MS);

    /** Resolve `rel` inside the clone (following symlinks), refusing escapes. */
    async function resolveInRepo(rel) {
        const realRoot = await fs.realpath(root).catch(() => root);
        let target = path.resolve(root, rel);
        target = await fs.realpath(target).catch(() => target);
        const within = path.relative(realRoot, target);
        if (within.startsWith("..") || path.isAbsolute(within))
            throw new RepoError(`Path escapes the repository: ${rel}`);
        return { target, rel: posix(within) };
    }

    async function ensureClone() {
        if (!(await isDir(path.join(root, ".git"))))
            throw new RepoError(
                `No repository clone at ${root}. Run syncRepo() first.`,
            );
    }

    async function grep(
        pattern,
        { path: sub, glob, caseSensitive, literal, contextLines, maxResults },
    ) {
        await ensureClone();
        const max = clamp(maxResults, 50, 1, MAX_MATCHES);
        const argv = [
            "--json",
            "--max-count",
            String(max),
            "--max-columns",
            String(MAX_LINE_CHARS),
        ];
        if (!caseSensitive) argv.push("--ignore-case");
        if (literal) argv.push("--fixed-strings");
        const context = clamp(contextLines, 0, 0, 10);
        if (context) argv.push("--context", String(context));
        if (glob) argv.push("--glob", glob);
        // Always pass an explicit search root: with none, ripgrep reads stdin
        // when it is not a TTY and silently finds nothing. `-e`/`--` keep a
        // leading "-" in the pattern or path from being read as a flag.
        const scope = sub ? (await resolveInRepo(sub)).rel : "";
        argv.push("-e", pattern, "--", scope && scope !== "." ? scope : "./");

        const { code, stdout, stderr } = await exec(
            run,
            "rg",
            argv,
            root,
            COMMAND_TIMEOUT_MS,
        );
        // rg exits 1 when there are simply no matches: not an error.
        if (code !== 0 && code !== 1)
            throw new RepoError(
                `ripgrep failed: ${stderr.trim().slice(0, 200)}`,
            );

        const matches = [];
        let count = 0;
        for (const line of stdout.split("\n")) {
            if (count >= max) break;
            let event;
            try {
                event = JSON.parse(line);
            } catch {
                continue;
            }
            const isMatch = event.type === "match";
            if (!isMatch && !(context && event.type === "context")) continue;
            const data = event.data;
            const text = data?.lines?.text;
            if (typeof text !== "string" || !data.path?.text) continue; // binary
            matches.push({
                // Strip the "./" search-root prefix so paths read like git paths.
                file: data.path.text.replace(/^\.\//, ""),
                line: data.line_number,
                text: text.replace(/\n$/, "").slice(0, MAX_LINE_CHARS),
                ...(isMatch ? {} : { context: true }),
            });
            if (isMatch) count++;
        }
        return {
            pattern,
            match_count: count,
            matches,
            truncated: count >= max,
        };
    }

    async function readFile(file, { startLine, endLine }) {
        await ensureClone();
        const { target } = await resolveInRepo(file);
        if (!(await isFile(target))) throw new RepoError(`Not a file: ${file}`);
        let text;
        try {
            text = await fs.readFile(target, "utf8");
        } catch (error) {
            throw new RepoError(`Could not read ${file}: ${error.message}`);
        }
        const lines = text.split("\n");
        const total = lines.length;
        const start = clamp(startLine, 1, 1, Number.MAX_SAFE_INTEGER);
        const end = Math.min(
            Number(endLine) > 0 ? Math.trunc(Number(endLine)) : total,
            total,
            start + MAX_FILE_LINES - 1,
        );
        return {
            file,
            total_lines: total,
            start_line: start,
            end_line: end,
            truncated: end < total,
            content: lines.slice(start - 1, end).join("\n"),
        };
    }

    async function listFiles(sub, { glob, maxResults }) {
        await ensureClone();
        const max = clamp(maxResults, 200, 1, MAX_LIST_ENTRIES);
        const argv = ["ls-files"];
        if (sub) await resolveInRepo(sub); // validate before passing through
        if (glob)
            argv.push("--", sub ? `${sub.replace(/\/+$/, "")}/${glob}` : glob);
        else if (sub) argv.push("--", sub);
        const { code, stdout, stderr } = await git(argv);
        if (code !== 0)
            throw new RepoError(
                `git ls-files failed: ${stderr.trim().slice(0, 200)}`,
            );
        const files = stdout.split("\n").filter(Boolean);
        return {
            path: sub || "(repo root)",
            file_count: files.length,
            files: files.slice(0, max),
            truncated: files.length > max,
        };
    }

    async function tree(sub, { depth }) {
        await ensureClone();
        const levels = clamp(depth, 2, 1, 4);
        const rel = sub ? (await resolveInRepo(sub)).rel : "";
        const prefix = rel === "." ? "" : rel;
        const { code, stdout, stderr } = await git(["ls-files"]);
        if (code !== 0)
            throw new RepoError(
                `git ls-files failed: ${stderr.trim().slice(0, 200)}`,
            );
        const entries = new Set();
        for (const file of stdout.split("\n").filter(Boolean)) {
            if (prefix && !file.startsWith(`${prefix}/`)) continue;
            const parts = (prefix ? file.slice(prefix.length + 1) : file).split(
                "/",
            );
            for (let level = 0; level < Math.min(levels, parts.length); level++)
                entries.add(
                    parts.slice(0, level + 1).join("/") +
                        (level + 1 < parts.length ? "/" : ""),
                );
        }
        return {
            path: sub || "(repo root)",
            depth: levels,
            entries: [...entries].sort().slice(0, MAX_LIST_ENTRIES),
        };
    }

    async function repoStatus() {
        await ensureClone();
        const { code, stdout } = await git(["log", "-1", "--format=%H|%cI|%s"]);
        if (code !== 0) throw new RepoError("Could not read repository status");
        const [sha, committedAt, ...subject] = stdout.trim().split("|");
        return {
            commit: sha,
            short_commit: sha.slice(0, 8),
            committed_at: committedAt,
            subject: subject.join("|"),
        };
    }

    // --- CodeGraph -------------------------------------------------------

    async function graphProcess(args, timeout = GRAPH_TIMEOUT_MS) {
        const { code, stdout, stderr } = await exec(
            run,
            "node",
            args,
            root,
            timeout,
            "CodeGraph",
        );
        if (code !== 0)
            throw new RepoError(
                `CodeGraph failed: ${stderr.trim().slice(0, 200)}`,
            );
        return stdout.trim();
    }

    async function codegraphJson(...args) {
        if (!(await isDir(path.join(root, ".codegraph"))))
            throw new RepoError(
                "No code graph built yet. Run syncRepo() first.",
            );
        if (!(await isFile(shimOf(appDir))))
            throw new RepoError(
                "Pinned CodeGraph dependency is not installed.",
            );
        const stdout = await graphProcess([shimOf(appDir), ...args]);
        if (!stdout) return {};
        try {
            return JSON.parse(stdout);
        } catch {
            throw new RepoError(stdout.slice(0, 200));
        }
    }

    async function graphApi(action, identifier, depth = 1) {
        if (!(await isFile(API_HELPER)))
            throw new RepoError("CodeGraph API helper is unavailable.");
        const stdout = await graphProcess([
            API_HELPER,
            action,
            identifier,
            String(depth),
        ]);
        try {
            const data = JSON.parse(stdout);
            return data && typeof data === "object" && !Array.isArray(data)
                ? data
                : {};
        } catch {
            throw new RepoError("CodeGraph API returned invalid JSON");
        }
    }

    const formatNodes = (nodes, limit) =>
        nodes.slice(0, limit).map((node) => ({
            id: node.id ?? null,
            symbol: node.name ?? null,
            qualified_name: node.qualifiedName ?? null,
            signature: node.signature ?? null,
            kind: node.kind ?? null,
            language: node.language ?? null,
            file: node.filePath ?? null,
            start_line: node.startLine ?? null,
            end_line: node.endLine ?? null,
        }));

    async function graphStatus() {
        const raw = await codegraphJson("status", "--json");
        const data =
            raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        const repo = await repoStatus();
        const changes = data.pendingChanges ?? {};
        const pending = ["added", "modified", "removed"].reduce(
            (sum, key) => sum + Number(changes[key] ?? 0),
            0,
        );
        return {
            available: Boolean(data.initialized),
            fresh: pending === 0 && !data.worktreeMismatch,
            revision: repo.commit,
            indexed_at: data.lastIndexed ?? null,
            version: data.version ?? null,
            files: data.fileCount ?? null,
            nodes: data.nodeCount ?? null,
            edges: data.edgeCount ?? null,
            pending_changes: changes,
        };
    }

    /** Fuzzy symbol discovery; use a returned stable ID for traversal. */
    async function symbols(query, limit) {
        const lim = clamp(limit, 20, 1, MAX_RESULTS);
        const data = await codegraphJson(
            "query",
            query,
            "--json",
            "--limit",
            String(lim),
        );
        const status = await graphStatus();
        const nodes = (Array.isArray(data) ? data : [])
            .filter((item) => item && typeof item === "object")
            .map((item) => item.node ?? item);
        const exact = nodes.filter((node) =>
            [node.id, node.name, node.qualifiedName].includes(query),
        );
        const results = formatNodes(exact.length ? exact : nodes, lim);
        return {
            query,
            relation: "symbols",
            revision: status.revision,
            fresh: status.fresh,
            count: results.length,
            results,
        };
    }

    async function relationship(action, symbol, limit, depth = 1) {
        const data = await graphApi(action, symbol, depth);
        const target = data.target ?? {};
        if (typeof target.id !== "string")
            throw new RepoError(
                "CodeGraph API did not return a stable target ID.",
            );
        const status = await graphStatus();
        let nodes = data.nodes ?? [];
        if (action === "impact")
            nodes = nodes.filter((node) => node.id !== target.id);
        const results = formatNodes(nodes, limit);
        return {
            symbol: target.qualifiedName || target.id,
            symbol_id: target.id,
            relation: action,
            revision: status.revision,
            fresh: status.fresh,
            depth: action === "impact" ? (data.depth ?? null) : null,
            count: results.length,
            results,
        };
    }

    /** Build or synchronize the graph with the same pinned CLI package. */
    async function syncGraph() {
        if (!(await isFile(shimOf(appDir))))
            throw new RepoError(
                "Pinned CodeGraph dependency is not installed.",
            );
        const exists = await isDir(path.join(root, ".codegraph"));
        const args = exists ? ["sync", "--quiet"] : ["init", ".", "--yes"];
        await graphProcess([shimOf(appDir), ...args], GRAPH_SYNC_TIMEOUT_MS);
        return { action: args[0], ok: true };
    }

    return {
        root,
        git,
        grep,
        readFile,
        listFiles,
        tree,
        repoStatus,
        graphStatus,
        symbols,
        callers: (s, limit) =>
            relationship("callers", s, clamp(limit, 20, 1, MAX_RESULTS)),
        callees: (s, limit) =>
            relationship("callees", s, clamp(limit, 20, 1, MAX_RESULTS)),
        impact: (s, depth) =>
            relationship(
                "impact",
                s,
                MAX_RESULTS,
                clamp(depth, 2, 1, MAX_IMPACT_DEPTH),
            ),
        syncGraph,
    };
}

const ACTIONS = [
    "grep",
    "read",
    "list",
    "tree",
    "symbols",
    "callers",
    "callees",
    "impact",
    "status",
];

const DESCRIPTION = `Explore the full pollinations/pollinations repository through a live local clone and a symbol graph. Never guess at code: look it up, and call this repeatedly to follow a thread.

Finding things:
- grep   - regex/literal search over file contents. Use when you know the exact string: a function name, a config key, an error message.
- read   - read a file, optionally a line range. Use after grep for full context.
- list   - list tracked files under a path and/or matching a glob.
- tree   - directory layout, to explore an unfamiliar area before drilling in.

Following relationships (symbol graph; pass the symbol as query):
- symbols - resolve matching symbols with stable IDs, qualified names, signatures, ranges, repository revision, and freshness. Run this first: callers/callees/impact reject ambiguous names, so pass the stable ID from here.
- callers - functions that call this symbol. More precise than grep: it distinguishes a real call from an import or a comment mentioning the name.
- callees - functions this symbol calls. Use to understand what something depends on.
- impact  - everything transitively affected by changing this symbol. Reaches files that never mention it by name, which grep can never find. Use for "what breaks if I change X?" and before suggesting any edit.

- status - current commit of the local clone, and whether the graph is available and fresh.

grep vs callers: grep finds every textual mention (including tests, imports, comments); callers finds actual call relationships.`;

/** The `code_search` tool over the local clone. */
export function codeSearchTool({ repoDir, run, appDir }) {
    const ops = repoOps({ repoDir, run, appDir });

    const dispatch = async (a) => {
        const need = (field) => {
            if (!a[field])
                throw new RepoError(
                    `${field} is required for action='${a.action}'`,
                );
        };
        switch (a.action) {
            case "grep":
                need("query");
                return ops.grep(a.query, {
                    path: a.path,
                    glob: a.glob,
                    caseSensitive: a.case_sensitive,
                    literal: a.literal,
                    contextLines: a.context_lines,
                    maxResults: a.max_results ?? 50,
                });
            case "read":
                need("path");
                return ops.readFile(a.path, {
                    startLine: a.start_line,
                    endLine: a.end_line,
                });
            case "list":
                return ops.listFiles(a.path || "", {
                    glob: a.glob,
                    maxResults: a.max_results ?? 50,
                });
            case "tree":
                return ops.tree(a.path || "", { depth: a.depth });
            case "symbols":
                need("query");
                return ops.symbols(a.query, a.max_results);
            case "callers":
                need("query");
                return ops.callers(a.query, a.max_results);
            case "callees":
                need("query");
                return ops.callees(a.query, a.max_results);
            case "impact":
                need("query");
                return ops.impact(a.query, a.depth);
            case "status": {
                const status = await ops.repoStatus();
                status.backends = {
                    local: true,
                    graph: await ops.graphStatus(),
                };
                return status;
            }
            default:
                throw new RepoError(
                    `Unknown action '${a.action}'. Use: ${ACTIONS.join(", ")}.`,
                );
        }
    };

    return {
        name: "code_search",
        description: DESCRIPTION,
        actions: Object.fromEntries(ACTIONS.map((action) => [action, 0])),
        // Semantic search moved to the hosted search_code; an exact grep is
        // the closest default when the agent names no action.
        defaultAction: "grep",
        parameters: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ACTIONS,
                    description: "Which operation to run (default grep).",
                },
                query: {
                    type: "string",
                    description:
                        "grep: the pattern. symbols: a name to search. callers/callees/impact: the stable symbol ID (an exact unambiguous name also works).",
                },
                path: {
                    type: "string",
                    description:
                        "Repo-relative path. Required for read; scopes grep/list/tree (e.g. 'enter.pollinations.ai/src').",
                },
                glob: {
                    type: "string",
                    description:
                        "Filename filter, e.g. '*.ts' or '**/*.test.ts'.",
                },
                start_line: {
                    type: "integer",
                    description: "read: first line (1-indexed).",
                },
                end_line: {
                    type: "integer",
                    description:
                        "read: last line. Omit to read to end (capped at 800 lines).",
                },
                literal: {
                    type: "boolean",
                    description:
                        "grep: treat the pattern as a literal string, not a regex.",
                },
                case_sensitive: {
                    type: "boolean",
                    description: "grep: match case exactly. Default false.",
                },
                context_lines: {
                    type: "integer",
                    description:
                        "grep: lines of surrounding context per match (max 10).",
                },
                max_results: {
                    type: "integer",
                    description:
                        "grep/list: cap on results (default 50; grep max 100, list max 300). symbols/callers/callees: cap on results (default 20, max 50).",
                },
                depth: {
                    type: "integer",
                    description:
                        "tree: directory levels to show (default 2, max 4). impact: how many hops to traverse (default 2, max 4).",
                },
            },
        },
        async run(args) {
            try {
                return await dispatch(args);
            } catch (error) {
                return { error: String(error?.message ?? error) };
            }
        },
    };
}

/** Fresh shallow clone; a failed or timed-out clone leaves no partial directory. */
async function cloneRepo(run, root, url, branch) {
    const parent = path.dirname(root);
    await fs.mkdir(parent, { recursive: true });
    const existed = await fs.stat(root).then(
        () => true,
        () => false,
    );
    try {
        const { code, stderr } = await exec(
            run,
            "git",
            [
                "clone",
                "--depth=1",
                "--filter=blob:none",
                "--branch",
                branch,
                url,
                root,
            ],
            parent,
            CLONE_TIMEOUT_MS,
            "git clone",
        );
        if (code !== 0)
            throw new RepoError(
                `git clone failed: ${stderr.trim().slice(0, 200)}`,
            );
    } catch (error) {
        // Otherwise the next sync would find a .git and fetch into a broken clone.
        if (!existed) await fs.rm(root, { recursive: true, force: true });
        throw error;
    }
}

/**
 * Bring the clone to origin/<branch> (clone on first run), then build or sync
 * the CodeGraph index over it. The clone sync throws on failure; a graph
 * failure leaves the fresh clone in place and is reported in `graph.error`.
 */
export async function syncRepo({ repoDir, run, url, branch, appDir }) {
    const ops = repoOps({ repoDir, run, appDir });
    if (await isDir(path.join(ops.root, ".git"))) {
        try {
            for (const args of [
                ["fetch", "--depth=1", "origin", branch],
                ["reset", "--hard", `origin/${branch}`],
            ]) {
                const { code, stderr } = await ops.git(args);
                if (code !== 0)
                    throw new RepoError(
                        `git ${args[0]} failed: ${stderr.trim().slice(0, 200)}`,
                    );
            }
        } catch (error) {
            // A clone without a commit (an interrupted first clone) is rebuilt;
            // a working clone is kept when only the network failed.
            if ((await ops.git(["rev-parse", "--verify", "HEAD"])).code === 0)
                throw error;
            await fs.rm(ops.root, { recursive: true, force: true });
            await cloneRepo(run, ops.root, url, branch);
        }
    } else await cloneRepo(run, ops.root, url, branch);
    const status = await ops.repoStatus();
    try {
        return { ...status, graph: await ops.syncGraph() };
    } catch (error) {
        return { ...status, graph: { ok: false, error: error.message } };
    }
}
