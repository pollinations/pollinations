import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_sql_mcp_test";
const EXPECTED_TOOLS = ["sql_format", "sql_split", "sql_strip_comments"];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "sql-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-sql-mcp.pollinations.ai"),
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
        new Request("https://pollinations-sql-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-sql-mcp.pollinations.ai", {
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

test("sql_format formats with dialect and keyword case options", async () => {
    const result = text(
        await call("sql_format", {
            sql: "select a,b from users where id=1",
            dialect: "postgresql",
        }),
    );
    assert.equal(result.dialect, "postgresql");
    assert.match(result.sql, /^SELECT\s+a,\s+b\s+FROM\s+users\s+WHERE\s+id = 1$/);

    const lower = text(
        await call("sql_format", {
            sql: "SELECT 1",
            keywordCase: "lower",
        }),
    );
    assert.match(lower.sql, /^select\s+1$/);

    const bad = text(
        await call("sql_format", { sql: "SELECT 1", dialect: "nope" }),
    );
    assert.ok(bad.error);
});

test("sql_split ignores semicolons in strings, comments and dollar quotes", async () => {
    const script = `SELECT 'a;b' AS x; -- comment; still comment
SELECT $$BEGIN
  RETURN 1;
END$$;
/* trailing; comment */`;
    const result = text(
        await call("sql_split", { sql: script, dialect: "postgresql" }),
    );
    assert.equal(result.count, 2);
    assert.equal(result.statements[0], "SELECT 'a;b' AS x");
    assert.match(result.statements[1], /SELECT \$\$BEGIN/);
    assert.match(result.statements[1], /END\$\$$/);

    const mysql = text(
        await call("sql_split", {
            sql: "SELECT 'it\\'s; fine'; SELECT 2",
            dialect: "mysql",
        }),
    );
    assert.equal(mysql.count, 2);
    assert.equal(mysql.statements[0], "SELECT 'it\\'s; fine'");
});

test("sql_strip_comments keeps strings intact and separates tokens", async () => {
    const result = text(
        await call("sql_strip_comments", {
            sql: "SELECT/* hi */1, '--not a comment' AS note -- real comment\nFROM t",
        }),
    );
    assert.equal(
        result.sql,
        "SELECT 1, '--not a comment' AS note \nFROM t",
    );

    const hash = text(
        await call("sql_strip_comments", {
            sql: "# heading\nSELECT 1",
            dialect: "mysql",
        }),
    );
    assert.equal(hash.sql, "SELECT 1");

    const bad = text(
        await call("sql_strip_comments", { sql: "SELECT 1", dialect: "bad dialect!" }),
    );
    assert.ok(bad.error);
});
