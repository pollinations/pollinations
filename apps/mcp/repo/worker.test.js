import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

afterEach(() => mock.restoreAll());

async function client(t, env) {
    const client = new Client({ name: "repo-test", version: "1" });
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://private.test/"), {
            fetch: (input, init) =>
                worker.fetch(
                    input instanceof Request ? input : new Request(input, init),
                    env,
                ),
        }),
    );
    t.after(() => client.close());
    return client;
}

const value = (result) => {
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
};

test("search_code runs a reranked hybrid search and links each passage to its indexed commit", async (t) => {
    const searches = [];
    const c = await client(t, {
        REPO_SEARCH: {
            async search(request) {
                searches.push(request);
                return {
                    chunks: [
                        {
                            score: 0.81234,
                            text: "export function bill() {}",
                            item: {
                                key: "enter.pollinations.ai/src/my billing.mjs.repo.txt",
                                metadata: { commit_sha: "abc123" },
                            },
                        },
                    ],
                };
            },
        },
    });
    const { results } = value(
        await c.callTool({
            name: "search_code",
            arguments: { query: "where is billing", limit: 3 },
        }),
    );
    assert.deepEqual(searches, [
        {
            query: "where is billing",
            ai_search_options: {
                retrieval: { retrieval_type: "hybrid", max_num_results: 3 },
                reranking: { enabled: true, match_threshold: 0 },
            },
        },
    ]);
    assert.deepEqual(results, [
        {
            path: "enter.pollinations.ai/src/my billing.mjs",
            score: 0.812,
            revision: "abc123",
            url: "https://github.com/pollinations/pollinations/blob/abc123/enter.pollinations.ai/src/my%20billing.mjs",
            content: "export function bill() {}",
        },
    ]);
});

test("read_file returns a line range from main", async (t) => {
    mock.method(globalThis, "fetch", async (input, init) => {
        assert.equal(
            input,
            "https://raw.githubusercontent.com/pollinations/pollinations/main/apps/my%20app/a.js",
        );
        assert.equal(init, undefined);
        return new Response("one\ntwo\nthree\nfour");
    });
    const c = await client(t, {});
    assert.deepEqual(
        value(
            await c.callTool({
                name: "read_file",
                arguments: {
                    path: "apps/my app/a.js",
                    startLine: 2,
                    endLine: 9,
                },
            }),
        ),
        {
            path: "apps/my app/a.js",
            startLine: 2,
            endLine: 4,
            totalLines: 4,
            url: "https://github.com/pollinations/pollinations/blob/main/apps/my%20app/a.js#L2-L4",
            content: "two\nthree\nfour",
        },
    );
});

test("read_file caps the response in bytes, not UTF-16 units", async (t) => {
    // 3,000,000 emoji are 6,000,000 UTF-16 units but 12,000,000 UTF-8 bytes.
    mock.method(
        globalThis,
        "fetch",
        async () => new Response("😀".repeat(3_000_000)),
    );
    const c = await client(t, {});
    const result = await c.callTool({
        name: "read_file",
        arguments: { path: "a.js" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /a\.js is larger than 10 MiB/);
});

test("read_file rejects paths outside the repository", async (t) => {
    mock.method(globalThis, "fetch", () => assert.fail("must not fetch"));
    const c = await client(t, {});
    for (const path of ["../secrets", "/etc/passwd", "a//b", "a/./b"]) {
        const result = await c.callTool({
            name: "read_file",
            arguments: { path },
        });
        assert.equal(result.isError, true, path);
    }
});

test("read_file rejects a start past the end and an end before the start", async (t) => {
    mock.method(globalThis, "fetch", async () => new Response("one\ntwo"));
    const c = await client(t, {});
    for (const [args, message] of [
        [{ startLine: 3 }, /past the end of a.js \(2 lines\)/],
        [{ startLine: 2, endLine: 1 }, /endLine must not be before startLine/],
    ]) {
        const result = await c.callTool({
            name: "read_file",
            arguments: { path: "a.js", ...args },
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, message);
    }
});

const callTool = (name, args, env) =>
    worker.fetch(
        new Request("https://private.test/", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            }),
        }),
        env,
    );

test("returns a usage receipt for a completed search and nothing for failures or reads", async () => {
    mock.method(globalThis, "fetch", async () => new Response("one\n"));
    const env = (search) => ({ REPO_SEARCH: { search } });
    const searched = await callTool(
        "search_code",
        { query: "billing" },
        env(async () => ({ chunks: [] })),
    );
    assert.equal(searched.headers.get("x-pollinations-mcp-cost"), "0");
    assert.equal(
        searched.headers.get("x-pollinations-mcp-adjustment-id"),
        "repo.search.v1",
    );
    const failed = await callTool(
        "search_code",
        { query: "billing" },
        env(async () => {
            throw new Error("rate limited");
        }),
    );
    assert.equal(failed.headers.get("x-pollinations-mcp-cost"), null);
    const read = await callTool("read_file", { path: "a.js" }, env());
    assert.equal(read.headers.get("x-pollinations-mcp-cost"), null);
});

test("search_code limits results to a folder and its subfolders", async (t) => {
    const searches = [];
    const c = await client(t, {
        REPO_SEARCH: {
            async search(request) {
                searches.push(request);
                return { chunks: [] };
            },
        },
    });
    value(
        await c.callTool({
            name: "search_code",
            arguments: {
                query: "billing",
                path: "/enter.pollinations.ai/src/",
            },
        }),
    );
    assert.deepEqual(searches[0].ai_search_options.retrieval.filters, {
        folder: {
            $gte: "enter.pollinations.ai/src/",
            $lt: "enter.pollinations.ai/src0",
        },
    });
});

test("search_code rejects a folder longer than AI Search can filter", async (t) => {
    const c = await client(t, {
        REPO_SEARCH: { search: async () => ({ chunks: [] }) },
    });
    // 63 ASCII bytes plus the slash fit; one multi-byte character more does not.
    const fits = "a".repeat(63);
    const tooLong = `${"a".repeat(62)}é`;
    for (const [path, ok] of [
        [fits, true],
        [tooLong, false],
    ]) {
        const result = await c.callTool({
            name: "search_code",
            arguments: { query: "x", path },
        });
        assert.equal(result.isError === true, !ok, path);
    }
});

const TREE = {
    truncated: false,
    tree: [
        { type: "tree", path: "apps" },
        { type: "blob", path: "README.md", size: 10 },
        { type: "blob", path: "apps/a/x.ts", size: 40 },
        { type: "blob", path: "apps/a/deep/y.ts", size: 40 },
        { type: "blob", path: "apps/b/z.md", size: 40 },
        { type: "blob", path: "apps/big.ts", size: 5 * 1024 * 1024 },
    ],
};
const FILES = {
    "apps/a/x.ts": "one\nNeedle here\nthree\nfour needle",
    "apps/a/deep/y.ts": "nothing\nneedle again",
    "apps/b/z.md": "needle in markdown",
};

// GitHub's tree and commit API plus raw file reads, recording every raw path.
function mockGithub(reads = []) {
    mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        if (url.endsWith("/git/trees/main?recursive=1"))
            return Response.json(TREE);
        if (url.endsWith("/commits/main"))
            return Response.json({
                sha: "0123456789abcdef",
                commit: {
                    committer: { date: "2026-12-01T00:00:00Z" },
                    message: "feat: subject\n\nbody",
                },
            });
        const path = decodeURIComponent(url.split("/main/")[1]);
        reads.push(path);
        return path in FILES
            ? new Response(FILES[path])
            : new Response("", { status: 404 });
    });
    return reads;
}

test("grep finds case-insensitive regex matches with file, line and context, in tree order", async (t) => {
    mockGithub();
    const c = await client(t, {});
    const result = value(
        await c.callTool({
            name: "grep",
            arguments: { pattern: "needle", path: "apps/a", contextLines: 1 },
        }),
    );
    assert.deepEqual(
        result.matches.map(({ file, line }) => [file, line]),
        [
            ["apps/a/x.ts", 2],
            ["apps/a/x.ts", 4],
            ["apps/a/deep/y.ts", 2],
        ],
    );
    assert.deepEqual(result.matches[0], {
        file: "apps/a/x.ts",
        line: 2,
        text: "Needle here",
        before: ["one"],
        after: ["three"],
    });
    assert.equal(result.truncated, false);
});

test("grep honours caseSensitive, literal, glob and maxResults, and skips files over 1 MiB", async (t) => {
    const reads = mockGithub([]);
    const c = await client(t, {});
    const grep = async (args) =>
        value(
            await c.callTool({
                name: "grep",
                arguments: { pattern: "needle", ...args },
            }),
        );
    assert.equal((await grep({ caseSensitive: true })).matchCount, 3);
    assert.equal((await grep({ glob: "*.md" })).matchCount, 1);
    assert.equal((await grep({ maxResults: 2 })).truncated, true);
    assert.equal(
        (await grep({ pattern: "n.edle", literal: true })).matchCount,
        0,
    );
    assert.equal((await grep({ pattern: "n.edle" })).matchCount, 4);
    assert.ok(!reads.includes("apps/big.ts"));
});

test("grep reports an invalid pattern and tells the caller when it left files unscanned", async (t) => {
    mockGithub();
    const c = await client(t, {});
    const bad = await c.callTool({
        name: "grep",
        arguments: { pattern: "(" },
    });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Invalid pattern/);

    mock.restoreAll();
    const many = Array.from({ length: 201 }, (_, i) => ({
        type: "blob",
        path: `f${i}.txt`,
        size: 1,
    }));
    mock.method(globalThis, "fetch", async (input) =>
        String(input).endsWith("recursive=1")
            ? Response.json({ tree: many })
            : new Response("hit"),
    );
    const limited = value(
        await c.callTool({ name: "grep", arguments: { pattern: "hit" } }),
    );
    assert.equal(limited.filesScanned, 200);
    assert.equal(limited.scanLimited, true);
    assert.match(
        limited.warning,
        /INCOMPLETE: only the first 200 of 201 files.*not mean the text is absent/,
    );
});

test("list_files filters by folder and glob and reports truncation", async (t) => {
    mockGithub();
    const c = await client(t, {});
    const list = async (args) =>
        value(await c.callTool({ name: "list_files", arguments: args }));
    assert.deepEqual((await list({ path: "apps/a" })).files, [
        "apps/a/x.ts",
        "apps/a/deep/y.ts",
    ]);
    assert.deepEqual((await list({ glob: "*.md" })).files, [
        "README.md",
        "apps/b/z.md",
    ]);
    assert.deepEqual((await list({ glob: "apps/a/*.ts" })).files, [
        "apps/a/x.ts",
    ]);
    assert.deepEqual((await list({ glob: "apps/**/*.ts" })).files, [
        "apps/a/x.ts",
        "apps/a/deep/y.ts",
    ]);
    const capped = await list({ limit: 2 });
    assert.equal(capped.files.length, 2);
    assert.equal(capped.fileCount, 5);
    assert.equal(capped.truncated, true);
});

test("tree maps folders to the requested depth, relative to the path", async (t) => {
    mockGithub();
    const c = await client(t, {});
    const tree = async (args) =>
        value(await c.callTool({ name: "tree", arguments: args }));
    assert.deepEqual((await tree({ depth: 1 })).entries, [
        "README.md",
        "apps/",
    ]);
    assert.deepEqual((await tree({ path: "apps/", depth: 2 })).entries, [
        "a/",
        "a/deep/",
        "a/x.ts",
        "b/",
        "b/z.md",
        "big.ts",
    ]);
});

test("status reports the commit on main and the tracked file count", async (t) => {
    mockGithub();
    const c = await client(t, {});
    assert.deepEqual(
        value(await c.callTool({ name: "status", arguments: {} })),
        {
            commit: "0123456789abcdef",
            shortCommit: "01234567",
            committedAt: "2026-12-01T00:00:00Z",
            subject: "feat: subject",
            fileCount: 5,
            truncated: false,
            note: value(await c.callTool({ name: "status", arguments: {} }))
                .note,
        },
    );
    assert.match(
        value(await c.callTool({ name: "status", arguments: {} })).note,
        /index.*can lag/,
    );
});

test("grep refuses nested quantifiers, and list_files defaults to 50 paths", async (t) => {
    const c = await client(t, {});
    mock.method(globalThis, "fetch", async (input) =>
        String(input).endsWith("recursive=1")
            ? Response.json({
                  tree: Array.from({ length: 80 }, (_, i) => ({
                      type: "blob",
                      path: `f${i}.txt`,
                      size: 1,
                  })),
              })
            : new Response("aaa"),
    );
    const bad = await c.callTool({
        name: "grep",
        arguments: { pattern: "(a+)+$" },
    });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /nested quantifiers|repeated group/);
    const listed = value(
        await c.callTool({ name: "list_files", arguments: {} }),
    );
    assert.equal(listed.files.length, 50);
});

test("grep refuses alternations inside repeated groups, which backtrack exponentially without a nested quantifier", async (t) => {
    mockGithub();
    const c = await client(t, {});
    // (\w|\w\w) and (a|ab) have overlapping branches: each extra character
    // doubles the backtracking work, so a 60-char word run outlives any
    // request budget. Nested alternations propagate to the quantified outer
    // group. None of these contain the nested quantifier the first guard
    // catches.
    for (const pattern of ["(\\w|\\w\\w)+!zz", "(a|ab)+c", "(x(?:y|yz))+z"]) {
        const bad = await c.callTool({ name: "grep", arguments: { pattern } });
        assert.equal(bad.isError, true, pattern);
        assert.match(bad.content[0].text, /alternation|repeated group/);
    }
    // Unquantified alternations still search normally, and literal mode
    // escapes the guard entirely.
    assert.equal(
        value(
            await c.callTool({
                name: "grep",
                arguments: { pattern: "(needle|pin)", path: "apps/a" },
            }),
        ).matches.length,
        3,
    );
    assert.equal(
        value(
            await c.callTool({
                name: "grep",
                arguments: {
                    pattern: "(\\w|\\w\\w)+!zz",
                    literal: true,
                    path: "apps/a",
                },
            }),
        ).matches.length,
        0,
    );
    // An alternation inside a character class is a literal pipe, not a
    // branch point: [n|] stays linear and stays allowed.
    assert.equal(
        value(
            await c.callTool({
                name: "grep",
                arguments: { pattern: "[n|]eedle", path: "apps/a" },
            }),
        ).matches.length,
        3,
    );
});

test("the new tools return no usage receipt and refuse a folder that escapes the repository", async (t) => {
    mockGithub();
    const c = await client(t, {});
    const escaped = await c.callTool({
        name: "list_files",
        arguments: { path: "../etc" },
    });
    assert.equal(escaped.isError, true);
    const listed = await callTool("list_files", {}, {});
    assert.equal(listed.headers.get("x-pollinations-mcp-cost"), null);
});

const SHA = "a".repeat(40);
const hit = (path, text, score = 0.5) => ({
    score,
    text,
    item: { key: `${path}.repo.txt`, metadata: { commit_sha: SHA } },
});

test("search_code adds line ranges and permalinks at the indexed revision, omitting them when the chunk is not found", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input) => {
        urls.push(input);
        return new Response("one\ntwo\nthree\nfour\nfive");
    });
    const c = await client(t, {
        REPO_SEARCH: {
            search: async () => ({
                chunks: [
                    hit("a.js", "three\nfour"),
                    hit("b.js", "not in the file"),
                ],
            }),
        },
    });
    const { results } = value(
        await c.callTool({
            name: "search_code",
            arguments: { query: "x", include_tests: true },
        }),
    );
    assert.equal(results[0].startLine, 3);
    assert.equal(results[0].endLine, 4);
    assert.equal(
        results[0].url,
        `https://github.com/pollinations/pollinations/blob/${SHA}/a.js#L3-L4`,
    );
    assert.equal(results[1].startLine, undefined);
    assert.equal(
        results[1].url,
        `https://github.com/pollinations/pollinations/blob/${SHA}/b.js`,
    );
    assert.equal(
        urls[0],
        `https://raw.githubusercontent.com/pollinations/pollinations/${SHA}/a.js`,
    );
});

test("search_code fuses queries by reciprocal rank, de-duplicates chunks and bills each search", async () => {
    mock.method(globalThis, "fetch", async () => new Response("zzz"));
    const lists = {
        q1: [hit("a.js", "A"), hit("b.js", "B")],
        q2: [hit("b.js", "B", 0.9), hit("c.js", "C")],
    };
    const response = await callTool(
        "search_code",
        { queries: ["q1", "q2"], include_tests: true },
        {
            REPO_SEARCH: {
                search: async ({ query }) => ({ chunks: lists[query] }),
            },
        },
    );
    assert.equal(
        response.headers.get("x-pollinations-mcp-adjustment-units"),
        "2",
    );
});

test("search_code ranks b.js first when two queries both return it", async (t) => {
    mock.method(globalThis, "fetch", async () => new Response("zzz"));
    const lists = {
        q1: [hit("a.js", "A"), hit("b.js", "B")],
        q2: [hit("b.js", "B", 0.9), hit("c.js", "C")],
    };
    const c = await client(t, {
        REPO_SEARCH: {
            search: async ({ query }) => ({ chunks: lists[query] }),
        },
    });
    const { results } = value(
        await c.callTool({
            name: "search_code",
            arguments: { queries: ["q1", "q2"], include_tests: true },
        }),
    );
    assert.deepEqual(
        results.map((r) => r.path),
        ["b.js", "a.js", "c.js"],
    );
    assert.equal(results[0].score, 0.9);
});

test("search_code demotes test files unless include_tests is set", async (t) => {
    mock.method(globalThis, "fetch", async () => new Response("zzz"));
    const c = await client(t, {
        REPO_SEARCH: {
            search: async () => ({
                chunks: [hit("src/a.test.ts", "T"), hit("src/a.ts", "S")],
            }),
        },
    });
    const paths = async (include_tests) =>
        value(
            await c.callTool({
                name: "search_code",
                arguments: { query: "x", include_tests },
            }),
        ).results.map((r) => r.path);
    assert.deepEqual(await paths(false), ["src/a.ts", "src/a.test.ts"]);
    assert.deepEqual(await paths(true), ["src/a.test.ts", "src/a.ts"]);
});

test("search_code runs one search per query and folder", async (t) => {
    let runs = 0;
    const c = await client(t, {
        REPO_SEARCH: {
            search: async () => {
                runs++;
                return { chunks: [] };
            },
        },
    });
    value(
        await c.callTool({
            name: "search_code",
            arguments: { queries: ["a", "b"], paths: ["x", "y"] },
        }),
    );
    assert.equal(runs, 4);
});

test("read_file reads at a validated ref and links to it", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input) => {
        urls.push(input);
        return new Response("one\ntwo");
    });
    const c = await client(t, {});
    const read = value(
        await c.callTool({
            name: "read_file",
            arguments: { path: "a.js", ref: SHA },
        }),
    );
    assert.equal(
        read.url,
        `https://github.com/pollinations/pollinations/blob/${SHA}/a.js#L1-L2`,
    );
    assert.match(urls[0], new RegExp(`/${SHA}/a.js$`));
    for (const ref of ["dev", "abc", "main/../x"]) {
        const bad = await c.callTool({
            name: "read_file",
            arguments: { path: "a.js", ref },
        });
        assert.equal(bad.isError, true, ref);
    }
});

const issueHit = (path, text, metadata) => ({
    score: 0.7,
    text,
    item: { key: path, metadata: { commit_sha: SHA, ...metadata } },
});

test("search_code kind filters to issues or PRs by folder and shapes their hits without line numbers", async (t) => {
    const searches = [];
    const c = await client(t, {
        REPO_SEARCH: {
            async search(request) {
                searches.push(request);
                return {
                    chunks: [
                        issueHit("issues/12.md", "Closes #3 stream cutoff", {
                            title: "Stream cutoff",
                            state: "closed",
                            closed_at: "2026-01-02T00:00:00Z",
                        }),
                        issueHit("pulls/13.md", "pr text", {
                            title: "Fix cutoff",
                            state: "merged",
                            closed_at: "2026-01-03T00:00:00Z",
                        }),
                    ],
                };
            },
        },
    });
    const { results } = value(
        await c.callTool({
            name: "search_code",
            arguments: { query: "cutoff", kind: "issue", path: "apps" },
        }),
    );
    assert.deepEqual(searches[0].ai_search_options.retrieval.filters, {
        folder: { $gte: "issues/", $lt: "issues0" },
    });
    assert.deepEqual(results, [
        {
            kind: "issue",
            number: 12,
            title: "Stream cutoff",
            state: "closed",
            url: "https://github.com/pollinations/pollinations/issues/12",
            closedAt: "2026-01-02T00:00:00Z",
            score: 0.7,
            snippet: "Closes #3 stream cutoff",
        },
    ]);
    const all = value(
        await c.callTool({
            name: "search_code",
            arguments: { query: "cutoff", kind: "all" },
        }),
    );
    assert.equal(all.results[1].kind, "pr");
    assert.equal(all.results[1].mergedAt, "2026-01-03T00:00:00Z");
    assert.equal(
        all.results[1].url,
        "https://github.com/pollinations/pollinations/pull/13",
    );
    assert.equal(all.results[1].startLine, undefined);
    assert.equal(searches[1].ai_search_options.retrieval.filters, undefined);
    const prs = value(
        await c.callTool({
            name: "search_code",
            arguments: { query: "cutoff", kind: "pr" },
        }),
    );
    assert.deepEqual(
        prs.results.map((r) => r.number),
        [13],
    );
    assert.deepEqual(searches[2].ai_search_options.retrieval.filters, {
        folder: { $gte: "pulls/", $lt: "pulls0" },
    });
});

test("search_code defaults to code and leaves issues and PRs out of it", async (t) => {
    mock.method(globalThis, "fetch", async () => new Response("x"));
    const c = await client(t, {
        REPO_SEARCH: {
            search: async () => ({
                chunks: [
                    issueHit("issues/1.md", "bug", {
                        title: "t",
                        state: "open",
                    }),
                    hit("a.js", "x"),
                ],
            }),
        },
    });
    const { results } = value(
        await c.callTool({ name: "search_code", arguments: { query: "x" } }),
    );
    assert.deepEqual(
        results.map((r) => r.path),
        ["a.js"],
    );
});
