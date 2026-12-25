import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_email_mcp_test";
const EXPECTED_TOOLS = [
    "email_extract_addresses",
    "email_parse",
    "email_validate",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "email-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-email-mcp.pollinations.ai"),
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
        new Request("https://pollinations-email-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-email-mcp.pollinations.ai", {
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

test("email_parse unfolds headers and splits addresses", async () => {
    const raw = [
        "From: Alice <alice@example.com>",
        "To: Bob <bob@example.com>,",
        ' "Carol, Dev" <carol@example.org>',
        "Subject: Hello",
        " there",
        "Date: Fri, 25 Dec 2026 10:00:00 +0000",
        "Message-ID: <abc@example.com>",
        "",
        "Body line 1",
        "Body line 2",
    ].join("\r\n");
    const parsed = text(await call("email_parse", { raw }));
    assert.equal(parsed.subject, "Hello there");
    assert.equal(parsed.from, "Alice <alice@example.com>");
    assert.deepEqual(parsed.to, [
        "Bob <bob@example.com>",
        '"Carol, Dev" <carol@example.org>',
    ]);
    assert.equal(parsed.messageId, "<abc@example.com>");
    assert.equal(parsed.body, "Body line 1\nBody line 2");
});

test("email_extract_addresses deduplicates case-insensitively", async () => {
    const input =
        "Write to Alice@Example.com or bob@example.org, cc ALICE@example.com. Not an email: foo@bar";
    const result = text(await call("email_extract_addresses", { text: input }));
    assert.deepEqual(result.addresses, [
        "Alice@Example.com",
        "bob@example.org",
    ]);
});

test("email_validate accepts good addresses and explains failures", async () => {
    assert.equal(
        text(await call("email_validate", { address: "a.b+tag@sub.example.co" }))
            .valid,
        true,
    );
    assert.equal(
        text(await call("email_validate", { address: "a..b@example.com" })).reason,
        "consecutive dots in local part",
    );
    assert.equal(
        text(await call("email_validate", { address: "user@localhost" })).reason,
        "domain needs at least two labels",
    );
    assert.equal(
        text(await call("email_validate", { address: "user@example.c" })).reason,
        "top-level domain needs at least two letters",
    );
});
