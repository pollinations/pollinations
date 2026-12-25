import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_html_mcp_test";
const EXPECTED_TOOLS = [
    "html_extract_links",
    "html_headings",
    "html_to_text",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "html-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-html-mcp.pollinations.ai"),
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
        new Request("https://pollinations-html-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-html-mcp.pollinations.ai", {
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

test("html_to_text drops scripts and styles and decodes entities", async () => {
    const html =
        '<style>.x{}</style><h1>Tom &amp; Jerry</h1><script>alert(1)</script><p>Caf&#233; &#x1F600;</p>';
    const result = text(await call("html_to_text", { html }));
    assert.equal(result.text, "Tom & Jerry\nCafé 😀");
});

test("html_extract_links classifies links and images", async () => {
    const html =
        '<a href="https://example.com/a">Docs</a> <img src="/img/cat.png" alt="Cat"> <a href="#top">Top</a>';
    const { links } = text(await call("html_extract_links", { html }));
    assert.deepEqual(
        links.map((l) => [l.text, l.kind, l.target]),
        [
            ["Docs", "link", "external"],
            ["Cat", "image", "internal"],
            ["Top", "link", "fragment"],
        ],
    );
});

test("html_headings returns levels in order", async () => {
    const html = "<h1>Title</h1><h2>Alpha</h2><h3>Beta</h3><h2>Gamma</h2>";
    const { headings } = text(await call("html_headings", { html }));
    assert.deepEqual(headings, [
        { level: 1, text: "Title" },
        { level: 2, text: "Alpha" },
        { level: 3, text: "Beta" },
        { level: 2, text: "Gamma" },
    ]);
});
