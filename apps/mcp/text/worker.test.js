import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_text_mcp_test";
const EXPECTED_TOOLS = [
    "case_convert",
    "diff_text",
    "regex_match",
    "text_stats",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "text-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-text-mcp.pollinations.ai"),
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
    assert.notEqual(result.isError, true);
    return JSON.parse(result.content[0].text);
}

test("serves health, requires bearer auth and lists tools", async () => {
    const health = await worker.fetch(
        new Request("https://pollinations-text-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-text-mcp.pollinations.ai", {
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

test("diff_text reports added and removed lines", async () => {
    const result = await call("diff_text", {
        before: "a\nb\nc",
        after: "a\nB\nc\nd",
    });
    assert.equal(text(result).diff, " a\n-b\n+B\n c\n+d");
});

test("text_stats counts words and lines", async () => {
    const result = await call("text_stats", {
        text: "Hello world.\nSecond line!",
    });
    const stats = text(result);
    assert.equal(stats.lines, 2);
    assert.equal(stats.words, 4);
    assert.equal(stats.sentences, 2);
    assert.ok(stats.bytes >= stats.characters);
});

test("case_convert handles camelCase boundaries", async () => {
    const result = await call("case_convert", {
        text: "helloWorldHTTPServer",
        style: "snake_case",
    });
    assert.equal(text(result).text, "hello_world_http_server");
});

test("regex_match returns captures and caps the number of matches", async () => {
    const result = await call("regex_match", {
        pattern: "(?<key>[a-z]+)=(\\d+)",
        text: "a=1 b=2 c=3",
    });
    const matches = text(result);
    assert.equal(matches.count, 3);
    assert.equal(matches.matches[0].groups.key, "a");
    assert.deepEqual(matches.matches[1].captures, ["b", "2"]);
});

test("regex_match reports invalid patterns without throwing", async () => {
    const result = await call("regex_match", {
        pattern: "[unterminated",
        text: "hello",
    });
    assert.ok(text(result).error);
});
