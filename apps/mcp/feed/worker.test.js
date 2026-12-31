import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_feed_mcp_test";
const EXPECTED_TOOLS = ["feed_discover", "feed_parse", "feed_search"];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient() {
    const client = new Client(
        { name: "feed-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, versionNegotiation: { mode: "auto" } },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://pollinations-feed-mcp.pollinations.ai"),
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

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Example News</title>
    <link>https://example.com/</link>
    <description><![CDATA[Latest <b>stories</b>]]></description>
    <item>
      <title>First &amp; Best</title>
      <link>https://example.com/1</link>
      <guid>S1</guid>
      <pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate>
      <description><![CDATA[<p>A <b>great</b> story about MCP.</p>]]></description>
      <content:encoded><![CDATA[<div>Full body here</div>]]></content:encoded>
      <dc:creator>Alice</dc:creator>
      <category>News</category>
      <category>Tech</category>
    </item>
    <item>
      <title>Second story</title>
      <link>https://example.com/2</link>
      <guid>S2</guid>
      <pubDate>Thu, 24 Dec 2026 09:00:00 GMT</pubDate>
      <description>About agents</description>
    </item>
  </channel>
</rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Example</title>
  <link href="https://atom.example.org/" rel="alternate"/>
  <subtitle>Short feed</subtitle>
  <entry>
    <id>urn:uuid:1</id>
    <title>Atom entry</title>
    <link href="https://atom.example.org/posts/1" rel="alternate"/>
    <link href="https://atom.example.org/posts/1.json" rel="self"/>
    <published>2026-12-20T12:00:00Z</published>
    <updated>2026-12-21T12:00:00Z</updated>
    <summary type="html">&lt;p&gt;Summary text&lt;/p&gt;</summary>
    <author><name>Bob</name></author>
  </entry>
</feed>`;

test("serves health, requires bearer auth and lists tools", async () => {
    const health = await worker.fetch(
        new Request("https://pollinations-feed-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://pollinations-feed-mcp.pollinations.ai", {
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

test("feed_parse handles RSS 2.0 with CDATA, entities and HTML stripping", async () => {
    const feed = text(await call("feed_parse", { xml: RSS }));
    assert.equal(feed.format, "rss");
    assert.equal(feed.title, "Example News");
    assert.equal(feed.link, "https://example.com/");
    assert.equal(feed.description, "Latest stories");
    assert.equal(feed.total, 2);
    assert.equal(feed.truncated, false);

    const [firstItem, secondItem] = feed.items;
    assert.equal(firstItem.title, "First & Best");
    assert.equal(firstItem.link, "https://example.com/1");
    assert.equal(firstItem.id, "S1");
    assert.equal(firstItem.published, "2026-12-25T10:00:00.000Z");
    assert.equal(firstItem.summary, "A great story about MCP.");
    assert.equal(firstItem.content, "Full body here");
    assert.equal(firstItem.author, "Alice");
    assert.deepEqual(firstItem.categories, ["News", "Tech"]);
    assert.equal(secondItem.summary, "About agents");

    const limited = text(await call("feed_parse", { xml: RSS, limit: 1 }));
    assert.equal(limited.items.length, 1);
    assert.equal(limited.total, 2);
    assert.equal(limited.truncated, true);

    const bad = text(await call("feed_parse", { xml: "<html><body>hi</body></html>" }));
    assert.ok(bad.error);
});

test("feed_parse handles Atom 1.0 entries", async () => {
    const feed = text(await call("feed_parse", { xml: ATOM }));
    assert.equal(feed.format, "atom");
    assert.equal(feed.title, "Atom Example");
    assert.equal(feed.link, "https://atom.example.org/");
    assert.equal(feed.description, "Short feed");
    assert.equal(feed.items.length, 1);
    const item = feed.items[0];
    assert.equal(item.id, "urn:uuid:1");
    assert.equal(item.title, "Atom entry");
    assert.equal(item.link, "https://atom.example.org/posts/1");
    assert.equal(item.published, "2026-12-20T12:00:00.000Z");
    assert.equal(item.updated, "2026-12-21T12:00:00.000Z");
    assert.equal(item.summary, "Summary text");
    assert.equal(item.author, "Bob");
});

test("feed_discover resolves and deduplicates feed links", async () => {
    const html = `<html><head>
        <link rel="alternate" type="application/rss+xml" title="Main RSS" href="/rss.xml">
        <link rel="alternate" type="application/atom+xml" href="https://example.com/atom.xml">
        <link rel="alternate" type="application/rss+xml" href="/rss.xml">
        <link rel="stylesheet" href="/style.css">
        <link rel="alternate" type="text/html" href="/index.html">
    </head></html>`;
    const result = text(
        await call("feed_discover", {
            html,
            baseUrl: "https://example.com/blog/",
        }),
    );
    assert.deepEqual(result.feeds, [
        {
            url: "https://example.com/rss.xml",
            type: "application/rss+xml",
            title: "Main RSS",
        },
        {
            url: "https://example.com/atom.xml",
            type: "application/atom+xml",
            title: null,
        },
    ]);
    assert.equal(result.truncated, false);
});

test("feed_search filters by keywords and since date", async () => {
    const byQuery = text(await call("feed_search", { xml: RSS, query: "mcp story" }));
    assert.equal(byQuery.count, 1);
    assert.equal(byQuery.matched, 1);
    assert.equal(byQuery.items[0].id, "S1");
    assert.equal(byQuery.feed.title, "Example News");

    const since = text(
        await call("feed_search", {
            xml: RSS,
            since: "2026-12-24T12:00:00Z",
        }),
    );
    assert.equal(since.count, 1);
    assert.equal(since.items[0].id, "S1");

    const limited = text(
        await call("feed_search", { xml: RSS, limit: 1 }),
    );
    assert.equal(limited.count, 1);
    assert.equal(limited.matched, 2);
    assert.equal(limited.truncated, true);

    const bad = text(
        await call("feed_search", { xml: RSS, since: "not-a-date" }),
    );
    assert.ok(bad.error);
});
