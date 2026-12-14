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
        assert.ok(init?.signal instanceof AbortSignal);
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

test("read_file aborts when the upstream fetch deadline fires", async (t) => {
    const timeoutError = new DOMException("Timed out", "TimeoutError");
    mock.method(AbortSignal, "timeout", () => AbortSignal.abort(timeoutError));
    mock.method(globalThis, "fetch", async (_input, init) => {
        assert.ok(init?.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, true);
        throw init.signal.reason;
    });
    const c = await client(t, {});
    const result = await c.callTool({
        name: "read_file",
        arguments: { path: "README.md" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Timed out/);
});

test("read_file cancels the response body stream on 404 and 5xx errors", async (t) => {
    for (const status of [404, 502]) {
        let cancelled = false;
        const fakeResponse = {
            ok: false,
            status,
            headers: new Headers(),
            body: {
                async cancel() {
                    cancelled = true;
                },
            },
        };
        mock.method(globalThis, "fetch", async () => fakeResponse);
        const c = await client(t, {});
        const result = await c.callTool({
            name: "read_file",
            arguments: { path: "missing.js" },
        });
        assert.equal(result.isError, true);
        assert.equal(
            cancelled,
            true,
            `expected body.cancel() on HTTP ${status}`,
        );
    }
});
