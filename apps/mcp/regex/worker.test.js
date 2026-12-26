import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_regex_mcp_test";
const EXPECTED_TOOLS = ["regex_match_all", "regex_replace", "regex_test"];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "regex-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-regex-mcp.pollinations.ai"),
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
        new Request("https://pollinations-regex-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-regex-mcp.pollinations.ai", {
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

test("regex_test reports first match with captures and named groups", async () => {
    const result = text(
        await call("regex_test", {
            pattern: "(?<year>\\d{4})-(?<month>\\d{2})",
            text: "released 2026-12",
        }),
    );
    assert.equal(result.matched, true);
    assert.equal(result.match.value, "2026-12");
    assert.equal(result.match.index, 9);
    assert.deepEqual(result.match.captures, ["2026", "12"]);
    assert.deepEqual(result.match.groups, { year: "2026", month: "12" });

    const miss = text(
        await call("regex_test", { pattern: "\\d+", text: "no digits" }),
    );
    assert.equal(miss.matched, false);

    const insensitive = text(
        await call("regex_test", {
            pattern: "hello",
            text: "say HELLO",
            flags: "i",
        }),
    );
    assert.equal(insensitive.matched, true);
});

test("regex_test rejects bad patterns and flags", async () => {
    const badPattern = text(
        await call("regex_test", { pattern: "(", text: "x" }),
    );
    assert.ok(badPattern.error);

    const badFlag = text(
        await call("regex_test", { pattern: "x", text: "x", flags: "z" }),
    );
    assert.equal(badFlag.error, "Unsupported flag: z");

    const dupFlag = text(
        await call("regex_test", { pattern: "x", text: "x", flags: "ii" }),
    );
    assert.equal(dupFlag.error, "Duplicate flag: i");
});

test("regex_match_all returns every match without needing the g flag", async () => {
    const result = text(
        await call("regex_match_all", {
            pattern: "\\b(\\d+)\\b",
            text: "a 1 b 22 c 333",
        }),
    );
    assert.equal(result.count, 3);
    assert.deepEqual(
        result.matches.map((m) => [m.value, m.index, m.captures[0]]),
        [
            ["1", 2, "1"],
            ["22", 6, "22"],
            ["333", 11, "333"],
        ],
    );
    assert.equal(result.truncated, false);
});

test("regex_replace expands $ substitutions and counts replacements", async () => {
    const all = text(
        await call("regex_replace", {
            pattern: "(\\d{4})-(\\d{2})-(\\d{2})",
            text: "from 2026-12-25 to 2027-01-01",
            replacement: "$3.$2.$1",
            flags: "g",
        }),
    );
    assert.equal(all.result, "from 25.12.2026 to 01.01.2027");
    assert.equal(all.replacements, 2);

    const firstOnly = text(
        await call("regex_replace", {
            pattern: "cat",
            text: "cat and cat",
            replacement: "dog",
        }),
    );
    assert.equal(firstOnly.result, "dog and cat");
    assert.equal(firstOnly.replacements, 1);

    const none = text(
        await call("regex_replace", {
            pattern: "zzz",
            text: "nothing here",
            replacement: "x",
            flags: "g",
        }),
    );
    assert.equal(none.result, "nothing here");
    assert.equal(none.replacements, 0);
});
