import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_media_mcp_test";
const EXPECTED_TOOLS = [
    "media_delete",
    "media_extend",
    "media_inspect",
    "media_library",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "media-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-media-mcp.pollinations.ai"),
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
        new Request("https://pollinations-media-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-media-mcp.pollinations.ai", {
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

test("media_library forwards filters and the caller's key", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(
            String(url),
            "https://media.pollinations.ai/media/mine?limit=5&source=uploaded",
        );
        assert.equal(
            new Headers(init.headers).get("authorization"),
            `Bearer ${TOKEN}`,
        );
        return Response.json({ items: [{ id: "abc", expiresAt: "2027-01-01T00:00:00.000Z" }] });
    });
    const result = await call("media_library", { limit: 5, source: "uploaded" });
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(text(result).items[0].id, "abc");
});

test("media_extend posts storedAt to the extend route", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(String(url), "https://media.pollinations.ai/media/abc/extend");
        assert.equal(init.method, "POST");
        assert.deepEqual(JSON.parse(init.body), {
            storedAt: "2026-12-25T10:00:00.000Z",
        });
        return Response.json({ expiresAt: "2027-01-24T10:00:00.000Z" });
    });
    const result = await call("media_extend", {
        id: "https://media.pollinations.ai/abc",
        storedAt: "2026-12-25T10:00:00.000Z",
    });
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(text(result).expiresAt, "2027-01-24T10:00:00.000Z");
});

test("media_delete chooses upload or library hide route", async (t) => {
    const seen = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        seen.push([String(url), init.method]);
        return new Response(null, { status: 204 });
    });
    assert.deepEqual(text(await call("media_delete", { id: "abc" })), {
        deleted: true,
        id: "abc",
    });
    assert.deepEqual(
        text(await call("media_delete", { id: "abc", hideGenerated: true })),
        { deleted: true, id: "abc" },
    );
    assert.deepEqual(seen, [
        ["https://media.pollinations.ai/media/abc", "DELETE"],
        ["https://media.pollinations.ai/media/mine/abc", "DELETE"],
    ]);
});

test("media_inspect reads HEAD headers and rejects unsafe IDs", async (t) => {
    t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(String(url), "https://media.pollinations.ai/abc");
        assert.equal(init.method, "HEAD");
        return new Response(null, {
            headers: {
                "content-type": "image/png",
                "content-length": "1234",
                "cache-control": "public, max-age=31536000",
            },
        });
    });
    const result = await call("media_inspect", { id: "abc" });
    assert.equal(text(result).contentType, "image/png");
    assert.equal(text(result).contentLength, "1234");

    const bad = await call("media_inspect", { id: "../etc/passwd" });
    assert.equal(bad.isError, true);
});
