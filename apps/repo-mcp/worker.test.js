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
                reranking: { enabled: true },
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
