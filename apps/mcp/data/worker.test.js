import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_data_mcp_test";
const EXPECTED_TOOLS = [
    "csv_to_json",
    "json_format",
    "json_query",
    "json_to_csv",
    "json_validate",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "data-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-data-mcp.pollinations.ai"),
        {
            fetch: localFetch,
            requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
        },
    );
    await client.connect(transport);
    return client;
}

async function call(name, args) {
    const client = await connectClient();
    try {
        return await client.callTool({ name, arguments: args });
    } finally {
        await client.close();
    }
}

function text(result) {
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return JSON.parse(result.content[0].text);
}

test("serves health, requires bearer auth and lists tools", async () => {
    const health = await worker.fetch(
        new Request("https://pollinations-data-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-data-mcp.pollinations.ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        }),
    );
    assert.equal(unauthorized.status, 401);

    const client = await connectClient();
    try {
        const tools = (await client.listTools()).tools;
        assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
    } finally {
        await client.close();
    }
});

test("json_validate reports type and parse errors", async () => {
    assert.deepEqual(text(await call("json_validate", { text: '{"a":[1,2]}' })), {
        valid: true,
        type: "object",
    });
    const bad = text(await call("json_validate", { text: '{"a":}' }));
    assert.equal(bad.valid, false);
    assert.equal(typeof bad.error, "string");
});

test("json_format pretty-prints, minifies and rejects invalid JSON", async () => {
    assert.equal(
        text(await call("json_format", { text: '{"a":1}', indent: 4 })).text,
        '{\n    "a": 1\n}',
    );
    assert.equal(
        text(await call("json_format", { text: '{ "a" : 1 }', minify: true })).text,
        '{"a":1}',
    );
    assert.ok(text(await call("json_format", { text: "nope" })).error);
});

test("json_query extracts by index, key and wildcard", async () => {
    const doc = JSON.stringify({
        users: [{ name: "Ada" }, { name: "Grace" }],
        meta: { count: 2 },
    });
    assert.deepEqual(text(await call("json_query", { json: doc, path: "users[1].name" })).matches, [
        "Grace",
    ]);
    assert.deepEqual(text(await call("json_query", { json: doc, path: "$.users[*].name" })).matches, [
        "Ada",
        "Grace",
    ]);
    assert.deepEqual(text(await call("json_query", { json: doc, path: "meta.count" })).matches, [2]);
    assert.deepEqual(text(await call("json_query", { json: doc, path: "missing.deep" })).matches, []);
});

test("csv_to_json handles quoted commas, quotes and newlines", async () => {
    const csv = 'name,note\nAda,"hi, ""there"""\nBob,"line1\nline2"';
    const result = text(await call("csv_to_json", { csv }));
    assert.deepEqual(result.rows, [
        { name: "Ada", note: 'hi, "there"' },
        { name: "Bob", note: "line1\nline2" },
    ]);
    const raw = text(await call("csv_to_json", { csv: "1,2\n3,4", header: false }));
    assert.deepEqual(raw.rows, [
        ["1", "2"],
        ["3", "4"],
    ]);
});

test("json_to_csv escapes cells and unions columns", async () => {
    const result = text(
        await call("json_to_csv", {
            json: JSON.stringify([
                { name: "Ada", note: 'hi, "there"' },
                { name: "Bob", extra: true },
            ]),
        }),
    );
    assert.deepEqual(result.columns, ["name", "note", "extra"]);
    assert.equal(result.csv, 'name,note,extra\nAda,"hi, ""there""",\nBob,,true');
    assert.ok(text(await call("json_to_csv", { json: '{"not":"array"}' })).error);
});
