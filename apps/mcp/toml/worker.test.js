import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_toml_mcp_test";
const EXPECTED_TOOLS = ["json_to_toml", "toml_to_json", "toml_validate"];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "toml-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-toml-mcp.pollinations.ai"),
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

const SAMPLE = `title = "TOML Example"

[owner]
name = "Tom"
dob = 1979-05-27T07:32:00Z

[database]
ports = [ 8000, 8001 ]
enabled = true

[[products]]
name = "Hammer"
sku = 738594937
`;

test("serves health, requires bearer auth and lists tools", async () => {
    const health = await worker.fetch(
        new Request("https://pollinations-toml-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-toml-mcp.pollinations.ai", {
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

test("toml_validate reports keys and parse errors with position", async () => {
    const valid = text(await call("toml_validate", { toml: SAMPLE }));
    assert.equal(valid.valid, true);
    assert.deepEqual(valid.keys, ["title", "owner", "database", "products"]);

    const bad = text(await call("toml_validate", { toml: "a = [1, 2\n" }));
    assert.equal(bad.valid, false);
    assert.equal(typeof bad.error, "string");
    assert.equal(typeof bad.line, "number");
});

test("toml_to_json parses tables, arrays and datetimes", async () => {
    const result = text(await call("toml_to_json", { toml: SAMPLE }));
    assert.deepEqual(result.json, {
        title: "TOML Example",
        owner: { name: "Tom", dob: "1979-05-27T07:32:00.000Z" },
        database: { ports: [8000, 8001], enabled: true },
        products: [{ name: "Hammer", sku: 738594937 }],
    });

    const bad = text(await call("toml_to_json", { toml: "title = " }));
    assert.ok(bad.error);
});

test("json_to_toml round-trips through toml_to_json", async () => {
    const input = {
        name: "app",
        server: { port: 8080, hosts: ["a", "b"] },
        items: [{ id: 1 }, { id: 2 }],
    };
    const toml = text(
        await call("json_to_toml", { json: JSON.stringify(input) }),
    ).toml;
    assert.match(toml, /name = "app"/);
    assert.match(toml, /\[server\]/);
    assert.match(toml, /\[\[items\]\]/);

    const back = text(await call("toml_to_json", { toml }));
    assert.deepEqual(back.json, input);

    assert.ok(text(await call("json_to_toml", { json: "[1,2]" })).error);
    assert.ok(text(await call("json_to_toml", { json: "not json" })).error);
});
