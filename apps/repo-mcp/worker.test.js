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
            requestInit: { headers: { Authorization: "Bearer sk_caller" } },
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

test("search_code embeds the query with the caller's key and returns indexed chunks", async (t) => {
    mock.method(globalThis, "fetch", async (input, init) => {
        assert.equal(
            input,
            "https://staging.gen.pollinations.ai/v1/embeddings",
        );
        assert.equal(
            new Headers(init.headers).get("authorization"),
            "Bearer sk_caller",
        );
        assert.deepEqual(JSON.parse(init.body), {
            model: "qwen3-embedding-8b",
            input: "where is billing",
            dimensions: 1536,
        });
        return Response.json({ data: [{ embedding: [0.1, 0.2] }] });
    });
    const queries = [];
    const env = {
        POLLINATIONS_BASE_URL: "https://staging.gen.pollinations.ai/",
        CODE_INDEX: {
            async query(vector, options) {
                queries.push([vector, options]);
                return {
                    matches: [
                        {
                            score: 0.81234,
                            metadata: {
                                file_path:
                                    "enter.pollinations.ai/src/billing.ts",
                                start_line: 10,
                                end_line: 59,
                                language: "typescript",
                                git_sha: "abc123",
                                content: "export function bill() {}",
                            },
                        },
                        // Chunks too large for the metadata cap carry no text.
                        {
                            score: 0.7,
                            metadata: { file_path: "big.json", content: "" },
                        },
                    ],
                };
            },
        },
    };
    const c = await client(t, env);
    const { results } = value(
        await c.callTool({
            name: "search_code",
            arguments: { query: "where is billing", limit: 3 },
        }),
    );
    assert.deepEqual(queries, [
        [[0.1, 0.2], { topK: 3, returnMetadata: "all" }],
    ]);
    assert.deepEqual(results, [
        {
            path: "enter.pollinations.ai/src/billing.ts",
            startLine: 10,
            endLine: 59,
            language: "typescript",
            score: 0.812,
            revision: "abc123",
            url: "https://github.com/pollinations/pollinations/blob/abc123/enter.pollinations.ai/src/billing.ts#L10-L59",
            content: "export function bill() {}",
        },
    ]);
});

test("search_code reports a failed embedding instead of searching", async (t) => {
    mock.method(
        globalThis,
        "fetch",
        async () => new Response("no pollen", { status: 402 }),
    );
    const c = await client(t, {
        CODE_INDEX: { query: () => assert.fail("must not query") },
    });
    const result = await c.callTool({
        name: "search_code",
        arguments: { query: "x" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /HTTP 402: no pollen/);
});

test("read_file returns a line range from main without the caller's key", async (t) => {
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
