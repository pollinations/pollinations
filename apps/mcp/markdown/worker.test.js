import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_markdown_mcp_test";
const EXPECTED_TOOLS = [
    "markdown_links",
    "markdown_outline",
    "markdown_shift_headings",
    "markdown_table_format",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "markdown-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-markdown-mcp.pollinations.ai"),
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
        new Request("https://pollinations-markdown-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-markdown-mcp.pollinations.ai", {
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

test("markdown_outline ignores fenced code and builds a TOC", async () => {
    const doc = "# Title\n\n```\n# not a heading\n```\n\n## Alpha\n\n### Beta\n";
    const result = text(await call("markdown_outline", { text: doc }));
    assert.deepEqual(result.headings, [
        { level: 1, title: "Title", line: 1 },
        { level: 2, title: "Alpha", line: 7 },
        { level: 3, title: "Beta", line: 9 },
    ]);
    assert.equal(
        result.toc,
        "- [Title](#title)\n  - [Alpha](#alpha)\n    - [Beta](#beta)",
    );
});

test("markdown_links classifies links, images and autolinks", async () => {
    const doc =
        'See [docs](https://example.com/a) and ![cat](/img/cat.png), plus [local](#top) and <https://example.org>.';
    const { links } = text(await call("markdown_links", { text: doc }));
    assert.deepEqual(
        links.map((l) => [l.text, l.kind, l.target]),
        [
            ["docs", "link", "external"],
            ["cat", "image", "internal"],
            ["local", "link", "fragment"],
            ["https://example.org", "autolink", "external"],
        ],
    );
    assert.ok(links.every((l) => l.line === 1));
});

test("markdown_shift_headings clamps levels and skips fenced code", async () => {
    const input = "# A\n\n```\n# code\n```\n\n###### Deep";
    const result = text(
        await call("markdown_shift_headings", { text: input, delta: 2 }),
    );
    assert.equal(result.text, "### A\n\n```\n# code\n```\n\n###### Deep");
});

test("markdown_table_format aligns columns by separator alignment", async () => {
    const input = "| name | age |\n|---|---:|\n| Ada | 36 |\n| Bo | 7 |";
    const result = text(await call("markdown_table_format", { text: input }));
    assert.equal(
        result.text,
        "| name | age |\n| ---- | --: |\n| Ada  |  36 |\n| Bo   |   7 |",
    );
    const bad = text(
        await call("markdown_table_format", { text: "no table here" }),
    );
    assert.ok(bad.error);
});
