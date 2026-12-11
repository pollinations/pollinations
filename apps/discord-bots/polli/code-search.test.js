import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { codeSearchTool, syncRepo } from "./code-search.js";
import { execute, offered, ROLES } from "./tools.js";

const sh = promisify(execFile);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (stderr, code = 1) => ({ code, stdout: "", stderr });

/** A clone dir (with .git, optional .codegraph) and an app dir with a CodeGraph shim. */
async function fixture({ graph = true, shim = true } = {}) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "polli-cs-"));
    const repoDir = path.join(base, "repo");
    const appDir = path.join(base, "app");
    await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    if (graph) await fs.mkdir(path.join(repoDir, ".codegraph"));
    if (shim) {
        const dir = path.join(appDir, "node_modules/@colbymchenry/codegraph");
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "npm-shim.js"), "");
    }
    await fs.writeFile(path.join(repoDir, "src/a.js"), "one\ntwo\nthree\n");
    await fs.writeFile(
        path.join(repoDir, "big.txt"),
        Array.from({ length: 1000 }, (_, i) => `l${i + 1}`).join("\n"),
    );
    return { base, repoDir, appDir };
}

/** Fake run: records calls, answers via `handler(cmd, args)`. */
function fake(handler) {
    const calls = [];
    const run = async (cmd, args, opts) => {
        calls.push({ cmd, args, ...opts });
        return handler(cmd, args, opts);
    };
    return { run, calls };
}

const call = (tool, args) => tool.run(args, { role: ROLES.member });
const LOG = "abc1234567890def|2026-09-04T00:00:00+00:00|fix: a | b";
const node = (id, name, extra = {}) => ({
    id,
    name,
    qualifiedName: name,
    kind: "function",
    language: "python",
    filePath: `${name}.py`,
    startLine: 1,
    endLine: 2,
    ...extra,
});

test("every path argument that escapes the clone is refused", async () => {
    const { repoDir, appDir } = await fixture();
    const { run, calls } = fake(() => ok());
    const tool = codeSearchTool({ repoDir, run, appDir });
    for (const args of [
        { action: "read", path: "../outside.txt" },
        { action: "read", path: path.resolve(repoDir, "..", "x") },
        { action: "grep", query: "x", path: "../.." },
        { action: "list", path: "../" },
        { action: "tree", path: "src/../../" },
    ]) {
        const result = await call(tool, args);
        assert.match(
            result.error,
            /escapes the repository/,
            JSON.stringify(args),
        );
    }
    assert.equal(calls.length, 0);
});

test("a symlink pointing out of the clone is refused", async (t) => {
    const { base, repoDir, appDir } = await fixture();
    await fs.writeFile(path.join(base, "secret.txt"), "s");
    try {
        await fs.symlink(
            path.join(base, "secret.txt"),
            path.join(repoDir, "link"),
        );
    } catch {
        return t.skip("symlinks unavailable");
    }
    const tool = codeSearchTool({ repoDir, run: fake(() => ok()).run, appDir });
    assert.match(
        (await call(tool, { action: "read", path: "link" })).error,
        /escapes/,
    );
});

test("without a clone every action reports it", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "polli-cs-"));
    const tool = codeSearchTool({
        repoDir: path.join(base, "none"),
        run: fake(() => ok()).run,
    });
    for (const action of ["read", "tree", "list", "status"]) {
        const r = await call(tool, { action, query: "x", path: "a" });
        assert.match(r.error, /No repository clone/, action);
    }
});

test("grep builds a safe argv, parses matches, clamps and flags truncation", async () => {
    const { repoDir, appDir } = await fixture();
    const event = (file, n, text) =>
        JSON.stringify({
            type: "match",
            data: {
                path: { text: file },
                line_number: n,
                lines: { text: `${text}\n` },
            },
        });
    const { run, calls } = fake(() =>
        ok(
            [
                event("./src/a.js", 1, "x".repeat(400)),
                JSON.stringify({ type: "begin" }),
                JSON.stringify({
                    type: "match",
                    data: { path: { text: "bin" }, lines: { bytes: "AA" } },
                }),
                event("./src/b.js", 2, "-b"),
                "not json",
            ].join("\n"),
        ),
    );
    const tool = codeSearchTool({ repoDir, run, appDir });
    const r = await call(tool, {
        action: "grep",
        query: "--evil",
        path: "src",
        glob: "*.js",
        literal: true,
        context_lines: 99,
        max_results: 2,
    });
    const { cmd, args, cwd, timeout } = calls[0];
    assert.equal(cmd, "rg");
    assert.equal(cwd, path.resolve(repoDir));
    assert.equal(timeout, 30_000);
    assert.deepEqual(args.slice(0, 6), [
        "--json",
        "--max-count",
        "2",
        "--max-columns",
        "300",
        "--ignore-case",
    ]);
    assert.ok(args.includes("--fixed-strings"));
    assert.equal(args[args.indexOf("--context") + 1], "10");
    assert.equal(args[args.indexOf("--glob") + 1], "*.js");
    assert.deepEqual(args.slice(-4), ["-e", "--evil", "--", "src"]);
    assert.equal(r.match_count, 2);
    assert.equal(r.matches[0].file, "src/a.js");
    assert.equal(r.matches[0].text.length, 300);
    assert.equal(r.matches[1].text, "-b");
    assert.equal(r.truncated, true);
});

test("grep: case-sensitive repo-wide search uses ./ and caps at 100; exit 1 is no matches; exit 2 errors", async () => {
    const { repoDir, appDir } = await fixture();
    let code = 1;
    const { run, calls } = fake(() => ({
        code,
        stdout: "",
        stderr: "regex parse error",
    }));
    const tool = codeSearchTool({ repoDir, run, appDir });
    const none = await call(tool, {
        action: "grep",
        query: "q",
        case_sensitive: true,
        max_results: 9999,
    });
    assert.deepEqual(none, {
        pattern: "q",
        match_count: 0,
        matches: [],
        truncated: false,
    });
    assert.ok(!calls[0].args.includes("--ignore-case"));
    assert.equal(
        calls[0].args[calls[0].args.indexOf("--max-count") + 1],
        "100",
    );
    assert.equal(calls[0].args.at(-1), "./");
    code = 2;
    assert.match(
        (await call(tool, { action: "grep", query: "(" })).error,
        /ripgrep failed: regex parse error/,
    );
});

test("grep returns context lines marked, without counting them", async () => {
    const { repoDir, appDir } = await fixture();
    const ev = (type, n) =>
        JSON.stringify({
            type,
            data: {
                path: { text: "./a" },
                line_number: n,
                lines: { text: `L${n}\n` },
            },
        });
    const { run } = fake(() =>
        ok([ev("context", 1), ev("match", 2), ev("context", 3)].join("\n")),
    );
    const tool = codeSearchTool({ repoDir, run, appDir });
    const r = await call(tool, {
        action: "grep",
        query: "x",
        context_lines: 1,
    });
    assert.equal(r.match_count, 1);
    assert.deepEqual(
        r.matches.map((m) => m.context ?? false),
        [true, false, true],
    );
});

test("timeouts surface as a clear error", async () => {
    const { repoDir, appDir } = await fixture();
    const tool = codeSearchTool({
        repoDir,
        appDir,
        run: async () => {
            throw Object.assign(new Error("killed"), { killed: true });
        },
    });
    assert.equal(
        (await call(tool, { action: "grep", query: "x" })).error,
        "Command timed out after 30s",
    );
});

test("read honours ranges, caps at 800 lines and rejects non-files", async () => {
    const { repoDir, appDir } = await fixture();
    const tool = codeSearchTool({ repoDir, run: fake(() => ok()).run, appDir });
    const small = await call(tool, {
        action: "read",
        path: "src/a.js",
        start_line: 2,
        end_line: 3,
    });
    assert.deepEqual(
        [
            small.start_line,
            small.end_line,
            small.content,
            small.truncated,
            small.total_lines,
        ],
        [2, 3, "two\nthree", true, 4],
    );
    const big = await call(tool, { action: "read", path: "big.txt" });
    assert.equal(big.end_line, 800);
    assert.equal(big.truncated, true);
    assert.equal(big.content.split("\n").length, 800);
    assert.match(
        (await call(tool, { action: "read", path: "src" })).error,
        /Not a file: src/,
    );
    assert.match(
        (await call(tool, { action: "read", path: "nope.js" })).error,
        /Not a file/,
    );
    assert.match(
        (await call(tool, { action: "read" })).error,
        /path is required for action='read'/,
    );
});

test("list passes path/glob to git ls-files and caps results", async () => {
    const { repoDir, appDir } = await fixture();
    const files = Array.from({ length: 400 }, (_, i) => `f${i}`).join("\n");
    const { run, calls } = fake(() => ok(files));
    const tool = codeSearchTool({ repoDir, run, appDir });
    const r = await call(tool, {
        action: "list",
        path: "src/",
        glob: "*.ts",
        max_results: 5000,
    });
    assert.deepEqual(calls[0].args, ["ls-files", "--", "src/*.ts"]);
    assert.equal(r.files.length, 300);
    assert.equal(r.file_count, 400);
    assert.equal(r.truncated, true);
    await call(tool, { action: "list", path: "src" });
    assert.deepEqual(calls[1].args, ["ls-files", "--", "src"]);
    const dflt = await call(tool, { action: "list" });
    assert.equal(dflt.files.length, 50);
    assert.equal(dflt.path, "(repo root)");
});

test("tree lists directories to the clamped depth under a prefix", async () => {
    const { repoDir, appDir } = await fixture();
    const { run } = fake(() =>
        ok("a/b/c/d.js\na/b/e.js\na/f.js\nroot.js\nz/y.js"),
    );
    const tool = codeSearchTool({ repoDir, run, appDir });
    assert.deepEqual((await call(tool, { action: "tree" })).entries, [
        "a/",
        "a/b/",
        "a/f.js",
        "root.js",
        "z/",
        "z/y.js",
    ]);
    const deep = await call(tool, { action: "tree", depth: 99 });
    assert.equal(deep.depth, 4);
    assert.ok(deep.entries.includes("a/b/c/d.js"));
    await fs.mkdir(path.join(repoDir, "a"));
    const scoped = await call(tool, { action: "tree", path: "a", depth: 1 });
    assert.deepEqual(scoped.entries, ["b/", "f.js"]);
});

test("status reports the commit (subject may contain |) and graph backend freshness", async () => {
    const { repoDir, appDir } = await fixture();
    const { run } = fake((cmd, args) =>
        cmd === "git"
            ? ok(`${LOG}\n`)
            : ok(
                  JSON.stringify({
                      initialized: true,
                      pendingChanges: { modified: 1 },
                      fileCount: 3,
                  }),
              ),
    );
    const tool = codeSearchTool({ repoDir, run, appDir });
    const s = await call(tool, { action: "status" });
    assert.equal(s.short_commit, "abc12345");
    assert.equal(s.subject, "fix: a | b");
    assert.equal(s.backends.local, true);
    assert.equal(s.backends.graph.available, true);
    assert.equal(s.backends.graph.fresh, false);
    assert.equal(s.backends.graph.revision, "abc1234567890def");
    assert.equal(s.backends.graph.files, 3);
});

test("graph is fresh only with no pending changes and no worktree mismatch", async () => {
    const { repoDir, appDir } = await fixture();
    let status = { initialized: true, pendingChanges: {} };
    const { run } = fake((cmd) =>
        cmd === "git" ? ok(LOG) : ok(JSON.stringify(status)),
    );
    const tool = codeSearchTool({ repoDir, run, appDir });
    assert.equal(
        (await call(tool, { action: "status" })).backends.graph.fresh,
        true,
    );
    status = { initialized: true, pendingChanges: {}, worktreeMismatch: true };
    assert.equal(
        (await call(tool, { action: "status" })).backends.graph.fresh,
        false,
    );
});

test("symbols prefers exact matches, keeps identity and revision, clamps the limit", async () => {
    const { repoDir, appDir } = await fixture();
    const response = [
        {
            node: node("method:abc", "process", {
                qualifiedName: "Client::process",
                signature: "(self)",
            }),
            score: 9,
        },
        { node: node("method:other", "processor"), score: 5 },
    ];
    const { run, calls } = fake((cmd, args) =>
        cmd === "git"
            ? ok(LOG)
            : args.includes("query")
              ? ok(JSON.stringify(response))
              : ok(JSON.stringify({ initialized: true })),
    );
    const tool = codeSearchTool({ repoDir, run, appDir });
    const r = await call(tool, {
        action: "symbols",
        query: "process",
        max_results: 999,
    });
    const q = calls.find((c) => c.args.includes("query"));
    assert.deepEqual(q.args.slice(1), [
        "query",
        "process",
        "--json",
        "--limit",
        "50",
    ]);
    assert.equal(q.timeout, 60_000);
    assert.equal(r.count, 1);
    assert.equal(r.results[0].id, "method:abc");
    assert.equal(r.results[0].qualified_name, "Client::process");
    assert.equal(r.revision, "abc1234567890def");
    assert.equal(r.fresh, true);
    // no exact match -> all fuzzy results
    const fuzzy = await call(tool, { action: "symbols", query: "proc" });
    assert.equal(fuzzy.count, 2);
});

test("graph actions need the graph and the pinned dependency", async () => {
    const noGraph = await fixture({ graph: false });
    const t1 = codeSearchTool({ ...noGraph, run: fake(() => ok()).run });
    assert.match(
        (await call(t1, { action: "symbols", query: "x" })).error,
        /No code graph built yet/,
    );
    const noShim = await fixture({ shim: false });
    const t2 = codeSearchTool({ ...noShim, run: fake(() => ok()).run });
    assert.match(
        (await call(t2, { action: "symbols", query: "x" })).error,
        /Pinned CodeGraph dependency is not installed/,
    );
    const { repoDir, appDir } = await fixture();
    const t3 = codeSearchTool({
        repoDir,
        appDir,
        run: fake(() => fail("boom")).run,
    });
    assert.match(
        (await call(t3, { action: "symbols", query: "x" })).error,
        /CodeGraph failed: boom/,
    );
    const t4 = codeSearchTool({
        repoDir,
        appDir,
        run: fake(() => ok("garbage")).run,
    });
    assert.equal(
        (await call(t4, { action: "symbols", query: "x" })).error,
        "garbage",
    );
});

test("callers/callees/impact use the exact-ID helper, exclude the impact target and clamp depth", async () => {
    const { repoDir, appDir } = await fixture();
    const target = node("function:one", "duplicate");
    const nodes = [target, node("function:c1", "caller_one")];
    const { run, calls } = fake((cmd, args) => {
        if (cmd === "git") return ok(LOG);
        if (args[0].endsWith("code-graph-api.cjs"))
            return ok(
                JSON.stringify({ target, nodes, depth: Number(args[3]) }),
            );
        return ok(JSON.stringify({ initialized: true }));
    });
    const tool = codeSearchTool({ repoDir, run, appDir });
    const callers = await call(tool, {
        action: "callers",
        query: "function:one",
    });
    const helper = calls.find((c) => c.args[0]?.endsWith("code-graph-api.cjs"));
    assert.deepEqual(helper.args.slice(1), ["callers", "function:one", "1"]);
    assert.equal(helper.cwd, path.resolve(repoDir));
    assert.equal(callers.symbol_id, "function:one");
    assert.equal(callers.relation, "callers");
    assert.equal(callers.depth, null);
    assert.equal(callers.count, 2);
    assert.equal(callers.revision, "abc1234567890def");
    const callees = await call(tool, {
        action: "callees",
        query: "function:one",
        max_results: 1,
    });
    assert.equal(callees.count, 1);
    const impact = await call(tool, {
        action: "impact",
        query: "function:one",
        depth: 99,
    });
    assert.deepEqual(
        impact.results.map((n) => n.symbol),
        ["caller_one"],
    );
    assert.equal(impact.depth, 4);
    const dflt = await call(tool, { action: "impact", query: "function:one" });
    assert.equal(dflt.depth, 2);
});

test("ambiguous or unknown symbols are rejected with the helper's message", async () => {
    const { repoDir, appDir } = await fixture();
    const tool = codeSearchTool({
        repoDir,
        appDir,
        run: fake(() =>
            fail(
                "Ambiguous symbol 'duplicate'. Use a stable ID. Candidates: a, b",
            ),
        ).run,
    });
    assert.match(
        (await call(tool, { action: "callers", query: "duplicate" })).error,
        /Ambiguous symbol.*stable ID/,
    );
    const noTarget = codeSearchTool({
        repoDir,
        appDir,
        run: fake(() => ok("{}")).run,
    });
    assert.match(
        (await call(noTarget, { action: "impact", query: "x" })).error,
        /stable target ID/,
    );
    const badJson = codeSearchTool({
        repoDir,
        appDir,
        run: fake(() => ok("nope")).run,
    });
    assert.match(
        (await call(badJson, { action: "callees", query: "x" })).error,
        /invalid JSON/,
    );
});

test("the tool offers exactly the local actions to members and validates arguments", async () => {
    const { repoDir, appDir } = await fixture();
    const tool = codeSearchTool({ repoDir, appDir, run: fake(() => ok()).run });
    const [def] = offered([tool], ROLES.member);
    assert.equal(def.name, "code_search");
    assert.deepEqual(def.parameters.properties.action.enum, [
        "grep",
        "read",
        "list",
        "tree",
        "symbols",
        "callers",
        "callees",
        "impact",
        "status",
    ]);
    for (const action of ["grep", "symbols", "callers", "callees", "impact"])
        assert.equal(
            (await call(tool, { action })).error,
            `query is required for action='${action}'`,
        );
    assert.match(
        (await call(tool, { action: "search", query: "x" })).error,
        /Unknown action 'search'/,
    );
});

test("syncRepo clones on first run, then the graph is initialised", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "polli-cs-"));
    const repoDir = path.join(base, "data", "repo");
    const { appDir } = await fixture();
    const { run, calls } = fake(async (cmd, args) => {
        if (args[0] === "clone")
            await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
        return cmd === "git" && args[0] === "log" ? ok(LOG) : ok();
    });
    const r = await syncRepo({
        repoDir,
        run,
        url: "https://x/r.git",
        branch: "main",
        appDir,
    });
    assert.deepEqual(calls[0].args, [
        "clone",
        "--depth=1",
        "--filter=blob:none",
        "--branch",
        "main",
        "https://x/r.git",
        path.resolve(repoDir),
    ]);
    assert.equal(calls[0].cwd, path.dirname(path.resolve(repoDir)));
    assert.equal(r.short_commit, "abc12345");
    assert.deepEqual(r.graph, { action: "init", ok: true });
    const init = calls.at(-1);
    assert.equal(init.cmd, "node");
    assert.deepEqual(init.args.slice(1), ["init", ".", "--yes"]);
    assert.equal(init.timeout, 300_000);
});

test("syncRepo on an existing clone fetches, hard-resets to origin/branch, then syncs the graph", async () => {
    const { repoDir, appDir } = await fixture();
    const { run, calls } = fake((cmd, args) =>
        args[0] === "log" ? ok(LOG) : ok(),
    );
    const r = await syncRepo({
        repoDir,
        run,
        url: "u",
        branch: "main",
        appDir,
    });
    assert.deepEqual(
        calls.slice(0, 2).map((c) => c.args),
        [
            ["fetch", "--depth=1", "origin", "main"],
            ["reset", "--hard", "origin/main"],
        ],
    );
    assert.deepEqual(calls.at(-1).args.slice(1), ["sync", "--quiet"]);
    assert.deepEqual(r.graph, { action: "sync", ok: true });
});

test("syncRepo throws on git failures and reports a graph failure without losing the sync", async () => {
    const { repoDir, appDir } = await fixture();
    await assert.rejects(
        syncRepo({
            repoDir,
            appDir,
            url: "u",
            branch: "main",
            run: fake((c, a) => (a[0] === "fetch" ? fail("no net") : ok())).run,
        }),
        /git fetch failed: no net/,
    );
    await assert.rejects(
        syncRepo({
            repoDir,
            appDir,
            url: "u",
            branch: "main",
            run: fake((c, a) => (a[0] === "reset" ? fail("bad ref") : ok()))
                .run,
        }),
        /git reset failed: bad ref/,
    );
    const r = await syncRepo({
        repoDir,
        appDir,
        url: "u",
        branch: "main",
        run: fake((cmd, a) =>
            cmd === "node"
                ? fail("index crashed")
                : a[0] === "log"
                  ? ok(LOG)
                  : ok(),
        ).run,
    });
    assert.equal(r.short_commit, "abc12345");
    assert.equal(r.graph.ok, false);
    assert.match(r.graph.error, /index crashed/);
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "polli-cs-"));
    await assert.rejects(
        syncRepo({
            repoDir: path.join(base, "r"),
            appDir,
            url: "u",
            branch: "main",
            run: fake(() => fail("denied")).run,
        }),
        /git clone failed: denied/,
    );
});

test("a failed or timed-out first clone leaves no partial directory and gets 300 s", async () => {
    const { appDir } = await fixture();
    for (const outcome of ["fail", "timeout"]) {
        const base = await fs.mkdtemp(path.join(os.tmpdir(), "polli-cs-"));
        const repoDir = path.join(base, "repo");
        const { run, calls } = fake(async () => {
            // git writes .git before the transfer dies
            await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
            if (outcome === "timeout")
                throw Object.assign(new Error("killed"), { timedOut: true });
            return fail("early EOF");
        });
        await assert.rejects(
            syncRepo({ repoDir, run, url: "u", branch: "main", appDir }),
            /git clone/,
        );
        assert.equal(calls[0].timeout, 300_000);
        assert.equal(
            await fs.stat(repoDir).then(
                () => true,
                () => false,
            ),
            false,
            outcome,
        );
    }
});

test("a clone without a commit is rebuilt; a working clone survives a network failure", async () => {
    const { repoDir, appDir } = await fixture();
    const { run, calls } = fake(async (cmd, args) => {
        if (args[0] === "fetch") return fail("bad object");
        if (args[0] === "rev-parse") return fail("Needed a single revision");
        if (args[0] === "clone")
            await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
        return args[0] === "log" ? ok(LOG) : ok();
    });
    const r = await syncRepo({
        repoDir,
        run,
        url: "u",
        branch: "main",
        appDir,
    });
    assert.deepEqual(
        calls.slice(0, 3).map((c) => c.args[0]),
        ["fetch", "rev-parse", "clone"],
    );
    assert.equal(r.short_commit, "abc12345");
    assert.equal(
        await fs.stat(path.join(repoDir, "src/a.js")).then(
            () => true,
            () => false,
        ),
        false,
        "old tree removed",
    );

    const working = await fixture();
    const offline = fake((cmd, args) =>
        args[0] === "fetch" ? fail("no net") : ok(),
    );
    await assert.rejects(
        syncRepo({ ...working, url: "u", branch: "main", run: offline.run }),
        /git fetch failed/,
    );
    assert.equal(
        offline.calls.some((c) => c.args[0] === "clone"),
        false,
    );
    assert.ok(await fs.stat(path.join(working.repoDir, "src/a.js")));
});

// The helper against a stub CodeGraph package: exact IDs isolate duplicates,
// ambiguous names are rejected, unknown IDs fail.
test("code-graph-api.cjs resolves exact IDs, rejects ambiguous names and unknown IDs", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "polli-helper-"));
    const pkg = path.join(dir, "node_modules/@colbymchenry/codegraph");
    await fs.mkdir(pkg, { recursive: true });
    await fs.copyFile(
        path.join(import.meta.dirname, "code-graph-api.cjs"),
        path.join(dir, "helper.cjs"),
    );
    await fs.writeFile(
        path.join(pkg, "index.js"),
        `const n = (id, name, filePath) => ({ id, name, qualifiedName: name, filePath, startLine: 1 });
const all = { d1: n("d1", "duplicate", "one.py"), d2: n("d2", "duplicate", "two.py"), c1: n("c1", "caller_one", "one.py") };
exports.CodeGraph = { open: async () => ({
  getNode: (id) => all[id],
  getNodesByName: (name) => Object.values(all).filter((x) => x.name === name),
  getCallers: (id) => (id === "d1" ? [{ node: all.c1 }] : []),
  getCallees: (id) => (id === "c1" ? [{ node: all.d1 }] : []),
  getImpactRadius: (id) => ({ nodes: new Map([["c1", all.c1]]), edges: [] }),
  close() {},
}) };`,
    );
    const helper = (...args) =>
        sh("node", [path.join(dir, "helper.cjs"), ...args], { cwd: dir });
    const out = async (...args) => JSON.parse((await helper(...args)).stdout);
    assert.deepEqual(
        (await out("callers", "d1", "1")).nodes.map((x) => x.name),
        ["caller_one"],
    );
    assert.deepEqual((await out("callers", "d2", "1")).nodes, []);
    assert.deepEqual(
        (await out("callees", "c1", "1")).nodes.map((x) => x.id),
        ["d1"],
    );
    assert.deepEqual(
        (await out("impact", "d1", "2")).nodes.map((x) => x.id).sort(),
        ["c1", "d1"],
    );
    assert.equal((await out("callers", "caller_one", "1")).target.id, "c1");
    await assert.rejects(helper("callers", "duplicate", "1"), (e) =>
        /Ambiguous symbol 'duplicate'. Use a stable ID/.test(e.stderr),
    );
    await assert.rejects(helper("callers", "function:missing", "1"), (e) =>
        /No exact symbol/.test(e.stderr),
    );
});

test("callers/callees default to 20 results, and a call without an action greps", async () => {
    const { repoDir, appDir } = await fixture();
    const target = node("function:one", "duplicate");
    const nodes = Array.from({ length: 30 }, (_, i) =>
        node(`function:c${i}`, `caller_${i}`),
    );
    const { run, calls } = fake((cmd, args) => {
        if (cmd === "git") return ok(LOG);
        if (args[0]?.endsWith("code-graph-api.cjs"))
            return ok(JSON.stringify({ target, nodes, depth: 1 }));
        return ok(JSON.stringify({ initialized: true }));
    });
    const tool = codeSearchTool({ repoDir, run, appDir });
    for (const action of ["callers", "callees"])
        assert.equal(
            (await call(tool, { action, query: "function:one" })).count,
            20,
        );
    // Semantic search moved to the hosted search_code: grep is the default.
    const out = await execute(
        [tool],
        { name: "code_search", arguments: '{"query":"parseMentions"}' },
        { role: ROLES.member },
    );
    assert.doesNotMatch(out, /action is required/);
    assert.ok(
        calls.some((c) => c.args.some((a) => /parseMentions/.test(a))),
        "grep ran with the query",
    );
});
