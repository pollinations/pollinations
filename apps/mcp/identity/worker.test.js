import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_identity_mcp_test";
const EXPECTED_TOOLS = [
    "jwt_decode",
    "password_generate",
    "ulid_generate",
    "uuid_generate",
];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "identity-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-identity-mcp.pollinations.ai"),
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
        new Request("https://pollinations-identity-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-identity-mcp.pollinations.ai", {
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

test("uuid_generate returns unique v4 UUIDs", async () => {
    const { uuids } = text(await call("uuid_generate", { count: 5 }));
    assert.equal(uuids.length, 5);
    assert.equal(new Set(uuids).size, 5);
    for (const u of uuids) {
        assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
});

test("ulid_generate returns increasing Crockford ULIDs with current timestamps", async () => {
    const before = Date.now();
    const { ulids } = text(await call("ulid_generate", { count: 20 }));
    const after = Date.now();
    assert.equal(ulids.length, 20);
    for (const u of ulids) {
        assert.match(u, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    }
    assert.deepEqual(ulids, [...ulids].sort());
    const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let ts = 0;
    for (const ch of ulids[0].slice(0, 10)) ts = ts * 32 + alphabet.indexOf(ch);
    assert.ok(ts >= before - 10 && ts <= after + 10, `${ts} not in [${before}, ${after}]`);
});

test("password_generate honors length, classes and ambiguous exclusion", async () => {
    const { passwords } = text(
        await call("password_generate", {
            length: 24,
            symbols: true,
            excludeAmbiguous: true,
            count: 3,
        }),
    );
    assert.equal(passwords.length, 3);
    for (const pw of passwords) {
        assert.equal(pw.length, 24);
        assert.match(pw, /[a-z]/);
        assert.match(pw, /[A-Z]/);
        assert.match(pw, /[0-9]/);
        assert.match(pw, /[!@#$%^&*()\-_=+\[\]{}<>?]/);
        assert.doesNotMatch(pw, /[Il1O0|]/);
    }
    const bad = text(
        await call("password_generate", {
            lower: false,
            upper: false,
            digits: false,
            symbols: false,
        }),
    );
    assert.ok(bad.error);
});

test("jwt_decode reads claims and expiry without verification", async () => {
    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const token = `${enc({ alg: "none", typ: "JWT" })}.${enc({ sub: "user-1", exp: 4102444800, iat: 1700000000 })}.sig`;
    const decoded = text(await call("jwt_decode", { token }));
    assert.equal(decoded.header.alg, "none");
    assert.equal(decoded.payload.sub, "user-1");
    assert.equal(decoded.signaturePresent, true);
    assert.equal(decoded.expired, false);
    assert.equal(decoded.expiresAt, "2100-01-01T00:00:00.000Z");
    assert.equal(decoded.issuedAt, "2023-11-14T22:13:20.000Z");

    const expired = text(
        await call("jwt_decode", {
            token: `${enc({ alg: "none" })}.${enc({ exp: 1000000000 })}.`,
        }),
    );
    assert.equal(expired.expired, true);
    assert.equal(expired.signaturePresent, false);

    const bad = text(await call("jwt_decode", { token: "only.two" }));
    assert.ok(bad.error);
});
