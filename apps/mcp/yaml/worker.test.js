import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_yaml_mcp_test";
const EXPECTED_TOOLS = [
    "json_to_yaml",
    "yaml_to_json",
    "yaml_validate",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "yaml-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-yaml-mcp.pollinations.ai"),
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
        new Request("https://pollinations-yaml-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-yaml-mcp.pollinations.ai", {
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

test("yaml_validate reports type and tab errors with position", async () => {
    assert.deepEqual(
        text(await call("yaml_validate", { yaml: "a: 1\nb: [x, y]\n" })),
        { valid: true, type: "object" },
    );
    const bad = text(await call("yaml_validate", { yaml: "a:\n\tb: 1\n" }));
    assert.equal(bad.valid, false);
    assert.equal(typeof bad.error, "string");
    assert.equal(typeof bad.line, "number");
});

test("yaml_to_json parses nested values and anchors", async () => {
    const result = text(
        await call("yaml_to_json", {
            yaml: "base: &base\n  retries: 3\nservice:\n  <<: *base\n  name: api\n  enabled: true\n",
        }),
    );
    assert.deepEqual(result.json, {
        base: { retries: 3 },
        service: { retries: 3, name: "api", enabled: true },
    });
});

test("json_to_yaml serializes and round-trips", async () => {
    const yaml = text(
        await call("json_to_yaml", { json: '{"a":1,"b":["x","y"]}' }),
    ).yaml;
    assert.equal(yaml, "a: 1\nb:\n  - x\n  - y\n");
    const back = text(await call("yaml_to_json", { yaml }));
    assert.deepEqual(back.json, { a: 1, b: ["x", "y"] });
    assert.ok(text(await call("json_to_yaml", { json: "not json" })).error);
});
