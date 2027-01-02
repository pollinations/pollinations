import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { getText } from "./fetch.js";
import { parseFeed } from "./tools/feeds.js";
import worker from "./worker.js";

async function client(options = {}) {
    const connection = new Client({ name: "test", version: "1.0.0" }, options);
    await connection.connect(
        new StreamableHTTPClientTransport(new URL("https://news.invalid/"), {
            fetch: (input, init) => worker.fetch(new Request(input, init)),
            requestInit: {
                headers: {
                    authorization: "Bearer sk_never_upstream",
                    cookie: "private=1",
                },
            },
        }),
    );
    return connection;
}

test("private worker exposes fifteen tools using the MCP transport", async () => {
    const c = await client();
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), [
        "earthquake_event",
        "earthquake_search",
        "feed_discover",
        "feed_read",
        "github_trending",
        "history_on_this_day",
        "hn_item",
        "hn_search",
        "hn_stories",
        "lobsters_stories",
        "spaceflight_news",
        "wayback_snapshots",
        "weather_alert",
        "weather_alerts",
        "weather_forecast",
        "wikipedia_most_read",
    ]);
    await c.close();
    assert.equal(
        (await worker.fetch(new Request("https://news.invalid/health"))).status,
        404,
    );
    assert.equal(
        (await worker.fetch(new Request("https://news.invalid/nope"))).status,
        404,
    );
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url)),
    );
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
});

test("modern MCP clients work without server-side sessions", async () => {
    const c = await client({ versionNegotiation: { mode: "auto" } });
    assert.equal(c.getProtocolEra(), "modern");
    assert.equal((await c.listTools()).tools.length, 15);
    await c.close();
});

test("spaceflight_news searches recent articles through a fixed endpoint and compact projection", async (t) => {
    let seen;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        seen = { url, request };
        assert.equal(url.origin, "https://api.spaceflightnewsapi.net");
        assert.equal(url.pathname, "/v4/articles/");
        assert.equal(url.searchParams.get("limit"), "2");
        assert.equal(url.searchParams.get("ordering"), "-published_at");
        assert.equal(url.searchParams.get("search"), "artemis iii");
        assert.equal(url.searchParams.get("news_site"), "NASA");
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        assert.match(request.headers.get("user-agent"), /Pollinations-News/);
        return Response.json({
            count: 12,
            results: [
                {
                    id: 41630,
                    title: "Artemis III test",
                    url: "https://example.com/artemis",
                    image_url: "https://example.com/image.jpg",
                    news_site: "NASA",
                    summary: `  ${"Long summary. ".repeat(80)}  `,
                    published_at: "2026-12-30T19:21:39Z",
                    updated_at: "2026-12-30T19:40:08Z",
                    featured: true,
                    authors: [{ name: "NASA" }, { name: null }, { name: 7 }],
                },
                {
                    id: 41629,
                    title: "Short note",
                    url: "https://example.com/short",
                    image_url: null,
                    news_site: "SpaceNews",
                    summary: " Short  summary.\nNext line. ",
                    published_at: "2026-12-29T10:00:00Z",
                    updated_at: null,
                    featured: false,
                    authors: [],
                },
            ],
        });
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "spaceflight_news",
        arguments: { query: "artemis iii", news_site: "NASA", limit: 2 },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.query, "artemis iii");
    assert.equal(payload.news_site, "NASA");
    assert.equal(payload.total, 12);
    assert.equal(payload.returned, 2);
    assert.equal(payload.articles[0].news_site, "NASA");
    assert.deepEqual(payload.articles[0].authors, ["NASA"]);
    assert.equal(payload.articles[0].featured, true);
    assert.equal(payload.articles[0].summary_truncated, true);
    assert.equal(payload.articles[0].summary.length, 600);
    assert.equal(payload.articles[1].summary, "Short summary. Next line.");
    assert.equal(payload.articles[1].summary_truncated, false);
    assert.equal(payload.articles[1].updated_at, null);
    assert.equal(seen.url.searchParams.get("search"), "artemis iii");
});

test("spaceflight_news rejects invalid filters before any request", async (t) => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
        requests += 1;
        return Response.json({ count: 0, results: [] });
    });
    const c = await client();
    t.after(() => c.close());
    for (const args of [{ limit: 0 }, { limit: 21 }, { query: "   " }]) {
        const result = await c.callTool({
            name: "spaceflight_news",
            arguments: args,
        });
        assert.equal(result.isError, true);
    }
    assert.equal(requests, 0);
});

test("spaceflight_news reports a malformed upstream instead of an empty list", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ results: null }),
    );
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "spaceflight_news",
        arguments: {},
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /article list/);
});

test("earthquakes use inclusive UTC dates, GeoJSON coordinates, fixed USGS egress and no credentials", async (t) => {
    const feature = {
        id: "us6000abcd",
        geometry: { coordinates: [139.7, 35.6, 12] },
        properties: {
            time: Date.parse("2026-01-02T03:04:05Z"),
            mag: 5.2,
            magType: "mww",
            place: "Japan",
            tsunami: 1,
            felt: 10,
            url: "https://earthquake.usgs.gov/earthquakes/eventpage/us6000abcd",
            status: "reviewed",
            alert: "green",
            sig: 500,
        },
    };
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(url.hostname, "earthquake.usgs.gov");
        assert.equal(new Headers(init.headers).has("authorization"), false);
        assert.equal(new Headers(init.headers).has("cookie"), false);
        assert.ok(init.signal instanceof AbortSignal);
        if (url.searchParams.has("eventid")) return Response.json(feature);
        assert.equal(url.searchParams.get("starttime"), "2026-01-01");
        assert.equal(
            url.searchParams.get("endtime"),
            "2026-01-02T23:59:59.999Z",
        );
        assert.equal(url.searchParams.get("latitude"), "35.6");
        assert.equal(url.searchParams.get("maxradiuskm"), "100");
        return Response.json({ features: [feature] });
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "earthquake_search",
        arguments: {
            start_date: "2026-01-01",
            end_date: "2026-01-02",
            near: { latitude: 35.6, longitude: 139.7, radius_km: 100 },
        },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const [event] = JSON.parse(result.content[0].text);
    assert.equal(event.latitude, 35.6);
    assert.equal(event.longitude, 139.7);
    assert.equal(event.depth_km, 12);
    assert.equal(event.tsunami, true);
    assert.equal(event.time, "2026-01-02T03:04:05.000Z");
    const detail = await c.callTool({
        name: "earthquake_event",
        arguments: { id: "us6000abcd" },
    });
    assert.notEqual(detail.isError, true, JSON.stringify(detail));
    assert.equal(JSON.parse(detail.content[0].text).status, "reviewed");
});

test("earthquake invalid dates and ranges fail before I/O; missing events are tool errors", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () => new Response(null, { status: 404 }),
    );
    const c = await client();
    t.after(() => c.close());
    for (const arguments_ of [
        { start_date: "2026-02-30" },
        { start_date: "2026-01-03", end_date: "2026-01-01" },
        { start_date: "2020-01-01", end_date: "2026-01-01" },
        { near: { latitude: 91, longitude: 0 } },
    ]) {
        assert.equal(
            (
                await c.callTool({
                    name: "earthquake_search",
                    arguments: arguments_,
                })
            ).isError,
            true,
        );
    }
    assert.equal(stub.mock.callCount(), 0);
    const missing = await c.callTool({
        name: "earthquake_event",
        arguments: { id: "us6000none" },
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /No earthquake/);
});

test("earthquake no-data answers are an empty search and a missing event, not parse errors", async (t) => {
    // USGS `nodata` answers a valid query with no matches by status alone:
    // 204 by default, 404 when asked. Neither carries a body to parse.
    let status = 204;
    t.mock.method(globalThis, "fetch", async () =>
        status === 204
            ? new Response(null, { status })
            : new Response("no data", { status }),
    );
    const c = await client();
    t.after(() => c.close());
    for (const noData of [204, 404]) {
        status = noData;
        const search = await c.callTool({
            name: "earthquake_search",
            arguments: {},
        });
        assert.notEqual(search.isError, true, JSON.stringify(search));
        assert.deepEqual(JSON.parse(search.content[0].text), []);
        const event = await c.callTool({
            name: "earthquake_event",
            arguments: { id: "us6000none" },
        });
        assert.equal(event.isError, true);
        assert.match(event.content[0].text, /No earthquake/);
    }
    // A genuine upstream failure is still an error, never an empty list.
    status = 500;
    const failed = await c.callTool({
        name: "earthquake_search",
        arguments: {},
    });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /HTTP 500/);
});

test("HN lists omit deleted items; requests never forward auth/cookies", async (t) => {
    t.mock.method(globalThis, "fetch", async (input, init) => {
        assert.equal(init.headers.Authorization, undefined);
        assert.equal(new Headers(init.headers).has("cookie"), false);
        assert.equal(init.redirect, "manual");
        const url = String(input);
        return Response.json(
            url.endsWith("topstories.json")
                ? [1, 2]
                : url.includes("/1.json")
                  ? { id: 1, title: "Live" }
                  : { id: 2, deleted: true },
        );
    });
    const c = await client();
    const result = await c.callTool({
        name: "hn_stories",
        arguments: { limit: 2 },
    });
    assert.deepEqual(JSON.parse(result.content[0].text), [
        { id: 1, title: "Live" },
    ]);
    await c.close();
});

test("invalid arguments fail before fetch", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", () =>
        assert.fail("must not fetch"),
    );
    const c = await client();
    for (const [name, args] of [
        ["hn_stories", { limit: 21 }],
        ["hn_item", { id: -1 }],
        ["hn_search", { query: " " }],
    ]) {
        const result = await c.callTool({ name, arguments: args });
        assert.equal(result.isError, true);
    }
    assert.equal(fetch.mock.callCount(), 0);
    await c.close();
});

test("missing items, rate limits, malformed upstream JSON remain tool errors", async (t) => {
    const c = await client();
    const mock = t.mock.method(globalThis, "fetch", async () =>
        Response.json(null),
    );
    assert.equal(
        (await c.callTool({ name: "hn_item", arguments: { id: 123 } })).isError,
        true,
    );
    mock.mock.mockImplementation(
        async () => new Response("slow down", { status: 429 }),
    );
    let result = await c.callTool({
        name: "hn_search",
        arguments: { query: "energy" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /429/);
    mock.mock.mockImplementation(
        async () => new Response("Your query was too short."),
    );
    result = await c.callTool({
        name: "hn_search",
        arguments: { query: "xx" },
    });
    assert.match(result.content[0].text, /too short/);
    assert.doesNotMatch(result.content[0].text, /rate limit/);
    await c.close();
});

test("search preserves upstream fields and correctly encodes query", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.searchParams.get("query"), "a&b");
        assert.match(url.pathname, /search_by_date/);
        return Response.json({ hits: [{ objectID: "1", title: "test" }] });
    });
    const c = await client();
    const result = await c.callTool({
        name: "hn_search",
        arguments: { query: "a&b", sort: "date" },
    });
    assert.deepEqual(JSON.parse(result.content[0].text), [
        { objectID: "1", title: "test" },
    ]);
    await c.close();
});

test("feed_discover reads a declared link and never forwards caller credentials", async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = String(input);
        requests.push({ url, init });
        if (url === "https://example.com/")
            return new Response(
                '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml">' +
                    '<link rel="stylesheet" href="/style.css"></head></html>',
                { headers: { "content-type": "text/html" } },
            );
        if (url === "https://example.com/feed.xml")
            return new Response(
                '<rss version="2.0"><channel><title>Example</title><item><title>One</title></item></channel></rss>',
                { headers: { "content-type": "application/rss+xml" } },
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const result = await c.callTool({
        name: "feed_discover",
        arguments: { url: "https://example.com" },
    });
    assert.notEqual(result.isError, true);
    const data = JSON.parse(result.content[0].text);
    assert.deepEqual(data.feeds, [
        { url: "https://example.com/feed.xml", type: "rss", title: "Example" },
    ]);
    // The caller's own headers stay behind: nothing reaches the site.
    for (const { init } of requests) {
        assert.equal(
            init.headers.Authorization ?? init.headers.authorization,
            undefined,
        );
        assert.equal(init.headers.Cookie ?? init.headers.cookie, undefined);
    }
    await c.close();
});

test("feed_discover asks for HTML so a strict site answers instead of 406", async (t) => {
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = String(input);
        const accept = new Headers(init.headers).get("accept") ?? "";
        if (!accept.includes("text/html"))
            return new Response("Not Acceptable", { status: 406 });
        if (url === "https://example.com/")
            return new Response(
                '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>',
                { headers: { "content-type": "text/html" } },
            );
        if (url === "https://example.com/feed.xml")
            return new Response(
                '<rss version="2.0"><channel><title>Strict</title></channel></rss>',
                { headers: { "content-type": "application/rss+xml" } },
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const result = await c.callTool({
        name: "feed_discover",
        arguments: { url: "https://example.com" },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text).feeds, [
        { url: "https://example.com/feed.xml", type: "rss", title: "Strict" },
    ]);
    await c.close();
});

test("feed_discover resolves declared links against the document base", async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        requests.push(url);
        if (url === "https://example.com/post")
            return new Response(
                '<html><head><base href="/blog/"><link rel="alternate" type="application/rss+xml" href="feed.xml"></head></html>',
                { headers: { "content-type": "text/html" } },
            );
        if (url === "https://example.com/blog/feed.xml")
            return new Response(
                '<rss version="2.0"><channel><title>Base</title></channel></rss>',
                { headers: { "content-type": "application/rss+xml" } },
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const data = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://example.com/post" },
            })
        ).content[0].text,
    );
    assert.deepEqual(data.feeds, [
        {
            url: "https://example.com/blog/feed.xml",
            type: "rss",
            title: "Base",
        },
    ]);
    // The declared link is read before the conventional paths, which still
    // probe the site root.
    assert.ok(
        requests.indexOf("https://example.com/blog/feed.xml") <
            requests.indexOf("https://example.com/feed.xml"),
    );
    await c.close();
});

test("feed_discover reads declared links whose quoted attributes contain >", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        if (url === "https://example.com/post")
            return new Response(
                '<html><head><base title="Site > Blog" href="/blog/"><link rel="alternate" type="application/rss+xml" title="News > World" href="feed.xml"></head></html>',
                { headers: { "content-type": "text/html" } },
            );
        if (url === "https://example.com/blog/feed.xml")
            return new Response(
                '<rss version="2.0"><channel><title>Quoted</title></channel></rss>',
                { headers: { "content-type": "application/rss+xml" } },
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const result = await c.callTool({
        name: "feed_discover",
        arguments: { url: "https://example.com/post" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text).feeds, [
        {
            url: "https://example.com/blog/feed.xml",
            type: "rss",
            title: "Quoted",
        },
    ]);
    await c.close();
});

test("feed_discover does not rescan a page of unclosed base markers", async (t) => {
    // A marker with no closing > must not make every later marker scan to the
    // end of the page, which is quadratic.
    const page = "<base ".repeat(80_000);
    t.mock.method(globalThis, "fetch", async (input) => {
        if (String(input) === "https://base-flood.example/")
            return new Response(page);
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const started = performance.now();
    const result = await c.callTool({
        name: "feed_discover",
        arguments: { url: "https://base-flood.example/" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text).feeds, []);
    assert.ok(performance.now() - started < 1000);
    await c.close();
});

test("feed_discover falls back to conventional paths and collapses one feed listed twice", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        if (url === "https://example.org/")
            return new Response(
                "<html><head><title>No links here</title></head></html>",
                {
                    headers: { "content-type": "text/html" },
                },
            );
        // The conventional list is probed in order, so /feed is the first hit.
        if (url === "https://example.org/feed")
            return new Response(
                '<feed xmlns="http://www.w3.org/2005/Atom"><title>Org</title></feed>',
                { headers: { "content-type": "application/atom+xml" } },
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const data = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://example.org" },
            })
        ).content[0].text,
    );
    assert.deepEqual(data.feeds, [
        { url: "https://example.org/feed", type: "atom", title: "Org" },
    ]);
    await c.close();
});

test("feed_discover probes conventional paths at the site root, not under the page", async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        requests.push(url);
        if (url === "https://example.net/blog/post")
            return new Response(
                "<html><head><title>Post</title></head></html>",
                {
                    headers: { "content-type": "text/html" },
                },
            );
        if (url === "https://example.net/feed")
            return new Response(
                '<feed xmlns="http://www.w3.org/2005/Atom"><title>Net</title></feed>',
                { headers: { "content-type": "application/atom+xml" } },
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const data = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://example.net/blog/post" },
            })
        ).content[0].text,
    );
    assert.deepEqual(data.feeds, [
        { url: "https://example.net/feed", type: "atom", title: "Net" },
    ]);
    assert.equal(
        requests.some(
            (url) =>
                new URL(String(url)).href ===
                "https://example.net/blog/post/feed",
        ),
        false,
    );
    await c.close();
});
test("feed_discover reports a feed it cannot read the title of, and no feed at all", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        if (url === "https://wordpress.example/")
            return new Response(
                '<link rel=alternate type="application/rss+xml" href=/feed/>',
                { headers: { "content-type": "text/html" } },
            );
        if (url === "https://wordpress.example/feed/")
            // WordPress ships a DOCTYPE, which is what feed_read refuses; the site
            // still publishes a feed, so the URL is reported without a title.
            return new Response(
                '<?xml version="1.0"?><!DOCTYPE html><rss version="2.0"><channel><title>WP</title></channel></rss>',
                { headers: { "content-type": "application/rss+xml" } },
            );
        if (url === "https://bare.example/")
            return new Response("<html></html>", {
                headers: { "content-type": "text/html" },
            });
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const dtd = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://wordpress.example" },
            })
        ).content[0].text,
    );
    assert.deepEqual(dtd.feeds, [
        { url: "https://wordpress.example/feed/", type: "rss", title: null },
    ]);

    const bare = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://bare.example" },
            })
        ).content[0].text,
    );
    // A site with no feed is an empty answer, not an error.
    assert.deepEqual(bare.feeds, []);
    await c.close();
});

test("feed_discover reports an incomplete search if no feed could be verified", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/") return new Response("<html></html>");
        if (url.pathname === "/feed") {
            if (url.hostname === "slow.example")
                throw new DOMException("Timed out", "TimeoutError");
            return new Response("Rate limited", { status: 429 });
        }
        if (url.hostname === "fallback.example" && url.pathname === "/rss")
            return new Response(
                '<rss version="2.0"><channel><title>Fallback</title></channel></rss>',
            );
        return new Response("Not found", { status: 404 });
    });
    const c = await client();
    for (const host of ["slow.example", "limited.example"]) {
        const result = await c.callTool({
            name: "feed_discover",
            arguments: { url: `https://${host}` },
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /discovery is incomplete/i);
    }
    const fallback = await c.callTool({
        name: "feed_discover",
        arguments: { url: "https://fallback.example" },
    });
    assert.notEqual(fallback.isError, true);
    assert.deepEqual(JSON.parse(fallback.content[0].text).feeds, [
        { url: "https://fallback.example/rss", type: "rss", title: "Fallback" },
    ]);
    await c.close();
});

test("feed_discover returns a URL that is already a feed without scanning it", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(
                '<rss version="2.0"><channel><title>Direct</title></channel></rss>',
                {
                    headers: { "content-type": "application/rss+xml" },
                },
            ),
    );
    const c = await client();
    const data = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://feeds.example/rss" },
            })
        ).content[0].text,
    );
    assert.deepEqual(data.feeds, [
        { url: "https://feeds.example/rss", type: "rss", title: "Direct" },
    ]);
    assert.equal(stub.mock.callCount(), 1);
    await c.close();
});

test("feed_discover reads the head of a homepage over 512 KiB and decodes &amp; in href", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = String(input);
        if (url === "https://big.example/")
            return new Response(
                '<html><head><link rel="alternate" type="application/rss+xml" href="/feed?format=rss&amp;lang=en"></head><body>' +
                    "x".repeat(600 * 1024) +
                    "</body></html>",
                { headers: { "content-type": "text/html" } },
            );
        if (url === "https://big.example/feed?format=rss&lang=en")
            return new Response(
                '<rss version="2.0"><channel><title>Big</title></channel></rss>',
            );
        return new Response("nope", { status: 404 });
    });
    const c = await client();
    const result = await c.callTool({
        name: "feed_discover",
        arguments: { url: "https://big.example" },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text).feeds, [
        {
            url: "https://big.example/feed?format=rss&lang=en",
            type: "rss",
            title: "Big",
        },
    ]);
    await c.close();
});

test("feed XML keeps inline Atom XHTML content in document order", () => {
    const atom = parseFeed(
        '<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><entry><title>Inline</title><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Read <a href="https://example.com">this</a> now</p></div></content></entry></feed>',
        "https://example.com/feed",
        10,
    );
    assert.equal(
        atom.entries[0].summary,
        '<div xmlns="http://www.w3.org/1999/xhtml"><p>Read <a href="https://example.com">this</a> now</p></div>',
    );
});

test("feed XML keeps inline Atom XHTML in summary, title and content", () => {
    const atom = parseFeed(
        '<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><entry><title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Title <i>x</i></div></title><summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Sum <b>bold</b></p></div></summary><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Body</p></div></content></entry></feed>',
        "https://example.com/feed",
        10,
    );
    assert.equal(
        atom.entries[0].title,
        '<div xmlns="http://www.w3.org/1999/xhtml">Title <i>x</i></div>',
    );
    assert.equal(
        atom.entries[0].summary,
        '<div xmlns="http://www.w3.org/1999/xhtml"><p>Sum <b>bold</b></p></div>',
    );
    const namespaced = parseFeed(
        '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:title>F</atom:title><atom:entry><atom:title>T</atom:title><atom:summary type="xhtml"><div><p>Ns sum</p></div></atom:summary></atom:entry></atom:feed>',
        "https://example.com/feed",
        10,
    );
    assert.equal(namespaced.entries[0].summary, "<div><p>Ns sum</p></div>");
    const selfClosing = parseFeed(
        '<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><entry><title>Empty</title><summary type="xhtml"/></entry><entry><title>Next</title><content type="xhtml"><div><p>Hello</p></div></content></entry></feed>',
        "https://example.com/feed",
        10,
    );
    assert.equal(selfClosing.entries[0].title, "Empty");
    assert.equal(selfClosing.entries[1].title, "Next");
    assert.equal(selfClosing.entries[1].summary, "<div><p>Hello</p></div>");
});

test("feed XML keeps its own title and description beside media and iTunes ones", () => {
    const entry = (item) =>
        parseFeed(
            `<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>T</title><item>${item}</item></channel></rss>`,
            "https://example.com/feed",
            10,
        ).entries[0];
    const both = entry(
        "<media:description>Photo</media:description><itunes:title>Short</itunes:title><title>Episode</title><description>Story</description>",
    );
    assert.equal(both.title, "Episode");
    assert.equal(both.summary, "Story");
    const extensionOnly = entry(
        "<itunes:title>Short</itunes:title><itunes:summary>Notes</itunes:summary>",
    );
    assert.equal(extensionOnly.title, "Short");
    assert.equal(extensionOnly.summary, "Notes");
});

test("feed XML reads an RSS link that carries a namespace declaration", () => {
    const feed = parseFeed(
        '<rss version="2.0"><channel><title>T</title><link xmlns="">https://example.com/</link><item><title>E</title><link xmlns:q="q">https://example.com/1</link></item></channel></rss>',
        "https://example.com/feed",
        10,
    );
    assert.equal(feed.link, "https://example.com/");
    assert.equal(feed.entries[0].link, "https://example.com/1");
});

test("feed XML skips an empty summary element", () => {
    const rss = parseFeed(
        '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>T</title><item><title>E</title><description/><content:encoded><![CDATA[Full content]]></content:encoded></item></channel></rss>',
        "https://example.com/feed",
        10,
    );
    assert.equal(rss.entries[0].summary, "Full content");
    const atom = parseFeed(
        '<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><title>E</title><summary type="xhtml"/><content type="text">Full content</content></entry></feed>',
        "https://example.com/feed",
        10,
    );
    assert.equal(atom.entries[0].summary, "Full content");
});

test("a self-closing Atom XHTML content does not swallow the next entry", () => {
    const atom = parseFeed(
        '<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><entry><title>Empty</title><content type="xhtml"/></entry><entry><title>Next</title><content type="xhtml"><div><p>Hello</p></div></content></entry></feed>',
        "https://example.com/feed",
        10,
    );
    assert.equal(atom.entries[0].title, "Empty");
    assert.equal(atom.entries[1].title, "Next");
    assert.equal(atom.entries[1].summary, "<div><p>Hello</p></div>");
});

test("feed_discover reads a page built to make its patterns backtrack", async (t) => {
    const pages = {
        // Small enough that the old pattern finishes, but takes over 10 seconds.
        "/doctype": "<!DOCTYPE ".repeat(900),
        "/declaration": "<?xml ".repeat(80_000),
        "/link": "<link ".repeat(80_000),
        "/links": `<link ${"a".repeat(2040)}>`.repeat(250),
        "/base": `<base ${"a".repeat(80_000)}>`,
        "/prolog":
            '<?xml version="1.0"?>\n<?xml-stylesheet href="a.xsl"?>\n<!DOCTYPE rss SYSTEM "https://[2001:db8::1]/rss.dtd" [<!ENTITY a "b">]>\n<rss version="2.0"></rss>',
    };
    t.mock.method(globalThis, "fetch", async (input) => {
        const page = pages[new URL(input).pathname];
        return page
            ? new Response(page)
            : new Response("nope", { status: 404 });
    });
    const c = await client();
    const discover = async (path) => {
        const result = await c.callTool({
            name: "feed_discover",
            arguments: { url: `https://slow.example${path}` },
        });
        return JSON.parse(result.content[0].text).feeds;
    };
    const started = performance.now();
    // The hostile pages declare no feed and no conventional path answers.
    for (const path of ["/doctype", "/declaration", "/link", "/links", "/base"])
        assert.deepEqual(await discover(path), []);
    assert.ok(performance.now() - started < 5000);
    // A real prolog is still skipped to reach the root element.
    assert.equal((await discover("/prolog"))[0].type, "rss");
    await c.close();
});

test("feed XML handles RSS attributes, CDATA, Atom single quotes and alternate links", () => {
    const rss = parseFeed(
        '<rss version="2.0"><channel><title>News &amp; More&#8217;s</title><link>https://example.com</link><item id="one"><title><![CDATA[A < B]]></title><link>/story</link><description><![CDATA[<p>text</p>]]></description></item></channel></rss>',
        "https://example.com/feed",
        10,
    );
    assert.equal(rss.title, "News & More’s");
    assert.equal(rss.entries[0].title, "A < B");
    assert.equal(rss.entries[0].link, "https://example.com/story");
    assert.equal(rss.entries[0].summary, "<p>text</p>");
    const atom = parseFeed(
        "<feed xmlns='http://www.w3.org/2005/Atom'><title>Atom</title><link rel='self' href='/feed'/><link rel='alternate' href='/'/><entry><title>First</title><link href='/first'/><summary>hi</summary></entry></feed>",
        "https://example.com/feed",
        1,
    );
    assert.equal(atom.link, "https://example.com/");
    assert.equal(atom.entries[0].link, "https://example.com/first");
    const namespaced = parseFeed(
        '<rss xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>RSS</title><item><dc:date>2026-10-24</dc:date><content:encoded><![CDATA[Full summary]]></content:encoded></item></channel></rss>',
        "https://example.com",
        10,
    );
    assert.equal(namespaced.entries[0].published, "2026-10-24");
    assert.equal(namespaced.entries[0].summary, "Full summary");
    assert.deepEqual(
        parseFeed(
            "<rss><channel><title>Empty</title></channel></rss>",
            "https://example.com",
            10,
        ).entries,
        [],
    );
});

test("feed summaries are cut at 2000 characters, not surrogate halves", () => {
    const summary = `${"a".repeat(1999)}😀`;
    const parsed = parseFeed(
        `<rss><channel><title>t</title><item><description><![CDATA[${summary}]]></description></item></channel></rss>`,
        "https://example.com",
        10,
    );
    assert.equal(parsed.entries[0].summary, summary);
    assert.equal(parsed.entries[0].summary.isWellFormed(), true);
});

test("feed parser accepts DOCTYPE and ENTITY text inside CDATA and comments", () => {
    const rss = parseFeed(
        '<!-- <!DOCTYPE html> <![CDATA[ <!ENTITY x "y"> ]]> --><rss version="2.0"><channel><title>T</title><!-- <!ENTITY x "y"> --><item><title>E</title><description><![CDATA[<!DOCTYPE html><p>Hello</p><!-- <!ENTITY x "y"> -->]]></description></item></channel></rss>',
        "https://example.com/feed",
        10,
    );
    assert.equal(
        rss.entries[0].summary,
        '<!DOCTYPE html><p>Hello</p><!-- <!ENTITY x "y"> -->',
    );
});

test("feed parser rejects DTD, entities, malformed XML, and non-feeds", () => {
    for (const xml of [
        '<!DOCTYPE rss [<!ENTITY x "abc">]><rss/>',
        '<!DOCTYPE rss><rss version="2.0"><channel><title>T</title></channel></rss>',
        '<!-- <!DOCTYPE html> --><!DOCTYPE rss [<!ENTITY x "abc">]><rss version="2.0"><channel><title>&x;</title></channel></rss>',
        '<!-- <![CDATA[ --><!DOCTYPE rss [<!ENTITY x "abc">]><rss version="2.0"><channel><title>&x;</title></channel></rss><!-- ]]> -->',
        '<?pi <![CDATA[ ?><!DOCTYPE rss [<!ENTITY x "abc">]><rss version="2.0"><channel><title>&x;</title></channel></rss><!-- ]]> -->',
        '<?pi <!DOCTYPE html ?><rss version="2.0"><channel><title>T</title></channel></rss>',
        "<rss><channel><item><description><![CDATA[<!DOCTYPE html></description></item></channel></rss>",
        "<rss><channel></rss>",
        "<html>not a feed</html>",
    ]) {
        assert.throws(() => parseFeed(xml, "https://example.com", 10));
    }
});

test("history_on_this_day reports the full count before the limit", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            selected: Array.from({ length: 5 }, (_, index) => ({
                text: `entry ${index}`,
                year: 2000 + index,
                pages: [],
            })),
        }),
    );
    const c = await client();
    const result = await c.callTool({
        name: "history_on_this_day",
        arguments: { month: 1, day: 15, limit: 2 },
    });
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.total, 5);
    assert.equal(parsed.items.length, 2);
    await c.close();
});

test("caller URL policy rejects credentials, localhost, IPs, and unsafe redirect hops", async (t) => {
    const mock = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(null, {
                status: 302,
                headers: { location: "http://127.0.0.1/" },
            }),
    );
    for (const url of [
        "http://localhost/",
        "http://localhost./",
        "http://127.1/",
        "http://[::1]/",
        "https://user:pass@example.com/",
        "file:///etc/passwd",
    ]) {
        await assert.rejects(getText(url), /public HTTP/);
    }
    assert.equal(mock.mock.callCount(), 0);
    await assert.rejects(getText("https://example.com"), /public HTTP/);
    assert.equal(mock.mock.callCount(), 1);
});

test("redirects are bounded and relative locations resolve against current hop", async (t) => {
    const seen = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        seen.push(String(url));
        return new Response(null, {
            status: 302,
            headers: { location: "/next" },
        });
    });
    await assert.rejects(getText("https://example.com/start"), /three times/);
    assert.equal(seen.length, 4);
    assert.equal(seen[1], "https://example.com/next");
});

test("stream size is bounded even without Content-Length", async (t) => {
    let cancelled = false;
    t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.enqueue(new Uint8Array(300 * 1024));
                    },
                    cancel() {
                        cancelled = true;
                    },
                }),
            ),
    );
    await assert.rejects(getText("https://example.com"), /512 KiB/);
    assert.equal(cancelled, true);
});

test("Wayback returns exact capture links and passes bounded CDX parameters", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.hostname, "web.archive.org");
        assert.equal(
            url.searchParams.get("url"),
            "https://example.com/?a=1&b=2",
        );
        assert.equal(url.searchParams.get("matchType"), "exact");
        assert.equal(url.searchParams.get("limit"), "-10");
        assert.equal(url.searchParams.get("fastLatest"), "true");
        return Response.json([
            ["timestamp", "original", "statuscode", "mimetype"],
            ["20240101000000", "https://example.com/", "200", "text/html"],
        ]);
    });
    const c = await client();
    const result = await c.callTool({
        name: "wayback_snapshots",
        arguments: { url: "https://example.com/?a=1&b=2" },
    });
    assert.equal(
        JSON.parse(result.content[0].text)[0].snapshot,
        "https://web.archive.org/web/20240101000000/https://example.com/",
    );
    await c.close();
});

test("Atom xml:base applies through feed, entry and link", () => {
    const result = parseFeed(
        `<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://example.net/base/"><title>Feed</title><entry xml:base="posts/"><title>One</title><link xml:base="2026/" href="hello"/></entry></feed>`,
        "https://example.org/feed.xml",
        1,
    );
    assert.equal(
        result.entries[0].link,
        "https://example.net/base/posts/2026/hello",
    );
});

const RDF_FEED = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel rdf:about="https://example.com/feed">
<title>Example</title>
<link>https://example.com/</link>
<description>Example feed</description>
<items><rdf:Seq><rdf:li rdf:resource="https://example.com/post"/></rdf:Seq></items>
</channel>
<item rdf:about="https://example.com/post">
<title>Post</title>
<link>https://example.com/post</link>
<description>Post body</description>
<dc:date>2026-12-05T12:00:00Z</dc:date>
</item>
</rdf:RDF>`;

test("reads an RSS 1.0 RDF feed that feed_discover reports", async (t) => {
    t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(RDF_FEED, {
                headers: { "content-type": "application/rdf+xml" },
            }),
    );
    const c = await client();
    const discovered = JSON.parse(
        (
            await c.callTool({
                name: "feed_discover",
                arguments: { url: "https://example.com/feed" },
            })
        ).content[0].text,
    );
    assert.deepEqual(discovered.feeds, [
        {
            url: "https://example.com/feed",
            type: "rdf",
            title: "Example",
        },
    ]);
    const read = JSON.parse(
        (
            await c.callTool({
                name: "feed_read",
                arguments: { url: "https://example.com/feed" },
            })
        ).content[0].text,
    );
    assert.equal(read.title, "Example");
    assert.deepEqual(read.entries, [
        {
            title: "Post",
            link: "https://example.com/post",
            published: "2026-12-05T12:00:00Z",
            summary: "Post body",
        },
    ]);
    await c.close();
});

test("RSS 1.0 links resolve against the RDF root xml:base", () => {
    const result = parseFeed(
        `<rdf:RDF xml:base="https://example.com/base/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"><channel><title>Example</title></channel><item><title>Post</title><link>post</link></item></rdf:RDF>`,
        "https://fallback.test/feed",
        1,
    );
    assert.equal(result.entries[0].link, "https://example.com/base/post");
});

test("empty pubDate does not hide dc:date in feed_read", () => {
    const result = parseFeed(
        `<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Example</title><item><title>Post</title><pubDate/><dc:date>2026-10-24</dc:date></item></channel></rss>`,
        "https://example.com/feed",
        1,
    );
    assert.equal(result.entries[0].published, "2026-10-24");
});

test("history_on_this_day reads each offered type under its own key", async (t) => {
    const paths = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        const u = new URL(url);
        assert.equal(u.hostname, "en.wikipedia.org");
        paths.push(u.pathname);
        const type = u.pathname.split("/")[5];
        return Response.json({
            [type]: [
                {
                    text: `${type} entry`,
                    ...(type === "holidays" ? {} : { year: 2001 }),
                    pages: [
                        {
                            title: "Wikipedia",
                            description: "Free online encyclopedia",
                            content_urls: {
                                desktop: {
                                    page: "https://en.wikipedia.org/wiki/Wikipedia",
                                },
                            },
                        },
                    ],
                },
            ],
        });
    });
    const c = await client();
    for (const type of ["selected", "deaths", "holidays"]) {
        const result = await c.callTool({
            name: "history_on_this_day",
            arguments: { month: 1, day: 15, type, limit: 5 },
        });
        assert.equal(result.isError, undefined);
        const parsed = JSON.parse(result.content[0].text);
        assert.equal(parsed.items[0].text, `${type} entry`);
        assert.equal(parsed.items[0].year, type === "holidays" ? null : 2001);
        assert.equal(parsed.items[0].pages[0].title, "Wikipedia");
    }
    assert.deepEqual(paths, [
        "/api/rest_v1/feed/onthisday/selected/01/15",
        "/api/rest_v1/feed/onthisday/deaths/01/15",
        "/api/rest_v1/feed/onthisday/holidays/01/15",
    ]);

    const missing = await c.callTool({
        name: "history_on_this_day",
        arguments: { month: 2, day: 30 },
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /Month 2 has no day 30/);
    assert.equal(paths.length, 3);
    await c.close();
});

test("weather alerts come from NWS, stay compact and honour the cap", async (t) => {
    const properties = {
        id: "urn:oid:2.49.0.1.840.0.abc",
        event: "Wind Advisory",
        severity: "Moderate",
        urgency: "Expected",
        certainty: "Likely",
        status: "Actual",
        messageType: "Update",
        category: "Met",
        response: "Execute",
        senderName: "NWS Hanford CA",
        headline: "Wind Advisory issued November 17 at 5:33AM PST",
        areaDesc: "Merced - Madera - Mendota",
        sent: "2026-11-17T05:33:00-08:00",
        onset: "2026-11-18T05:00:00-08:00",
        ends: "2026-11-18T17:00:00-08:00",
        expires: "2026-11-17T13:45:00-08:00",
        description: "x".repeat(600),
        instruction: "y".repeat(190),
    };
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(url.hostname, "api.weather.gov");
        assert.equal(url.pathname, "/alerts/active");
        assert.equal(new Headers(init.headers).has("authorization"), false);
        assert.equal(new Headers(init.headers).has("cookie"), false);
        assert.equal(init.headers.Accept, "application/json");
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(url.searchParams.get("area"), "CA,OR");
        assert.equal(url.searchParams.get("severity"), "Severe");
        assert.equal(url.searchParams.get("urgency"), "Immediate");
        return Response.json({
            features: [{ properties }, { properties }, { properties }],
        });
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "weather_alerts",
        arguments: {
            area: "CA,OR",
            severity: "Severe",
            urgency: "Immediate",
            limit: 2,
        },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const alerts = JSON.parse(result.content[0].text);
    assert.equal(alerts.length, 2);
    const [first] = alerts;
    assert.equal(first.event, "Wind Advisory");
    assert.equal(first.sender_name, "NWS Hanford CA");
    assert.equal(first.area_desc, "Merced - Madera - Mendota");
    assert.equal(first.message_type, "Update");
    // The long prose is what weather_alert is for, so the list leaves it out.
    assert.equal("description" in first, false);
    assert.equal("instruction" in first, false);
});

test("weather distinguishes an empty alert list from an unavailable list", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ type: "FeatureCollection", features: [] }),
    );
    const c = await client();
    try {
        const call = () =>
            c.callTool({ name: "weather_alerts", arguments: { area: "CA" } });
        assert.deepEqual(JSON.parse((await call()).content[0].text), []);

        fetch.mock.mockImplementation(async () =>
            Response.json({ message: "Unavailable" }),
        );
        assert.equal((await call()).isError, true);

        fetch.mock.mockImplementation(
            async () => new Response(null, { status: 404 }),
        );
        assert.equal((await call()).isError, true);
    } finally {
        await c.close();
    }
});

test("weather alert detail adds the prose and an expired id becomes a tool error", async (t) => {
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(url.hostname, "api.weather.gov");
        assert.equal(init.headers.Accept, "application/json");
        if (url.pathname === "/alerts/urn%3Aoid%3A2.49.0.1.840.0.live")
            return Response.json({
                properties: {
                    id: "urn:oid:2.49.0.1.840.0.live",
                    event: "Flood Warning",
                    description: "The river is rising.",
                    instruction: "Move to higher ground.",
                },
            });
        return Response.json({ title: "Not Found" }, { status: 404 });
    });
    const c = await client();
    t.after(() => c.close());
    const detail = await c.callTool({
        name: "weather_alert",
        arguments: { id: "urn:oid:2.49.0.1.840.0.live" },
    });
    assert.notEqual(detail.isError, true, JSON.stringify(detail));
    const parsed = JSON.parse(detail.content[0].text);
    assert.equal(parsed.event, "Flood Warning");
    assert.equal(parsed.description, "The river is rising.");
    assert.equal(parsed.instruction, "Move to higher ground.");
    const gone = await c.callTool({
        name: "weather_alert",
        arguments: { id: "urn:oid:2.49.0.1.840.0.gone" },
    });
    assert.equal(gone.isError, true);
    assert.match(gone.content[0].text, /expired/);
});

test("weather rejects a lowercase area and an out-of-range limit before any I/O", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("no request expected");
    });
    const c = await client();
    t.after(() => c.close());
    for (const arguments_ of [
        { area: "ca" },
        { area: "C" },
        { area: "CA," },
        { area: "CA", limit: 0 },
        { area: "CA", limit: 51 },
        { area: "CA", severity: "severe" },
        { area: "CA", urgency: "Later" },
    ]) {
        assert.equal(
            (
                await c.callTool({
                    name: "weather_alerts",
                    arguments: arguments_,
                })
            ).isError,
            true,
            JSON.stringify(arguments_),
        );
    }
    assert.equal(stub.mock.callCount(), 0);
});

test("weather forecast resolves the NWS grid and returns daily and capped hourly periods", async (t) => {
    const calls = [];
    const period = {
        number: 1,
        name: "Today",
        startTime: "2026-12-22T09:00:00-06:00",
        endTime: "2026-12-22T18:00:00-06:00",
        isDaytime: true,
        temperature: 45,
        temperatureUnit: "F",
        probabilityOfPrecipitation: { unitCode: "wmoUnit:percent", value: 20 },
        windSpeed: "10 mph",
        windDirection: "SW",
        shortForecast: "Mostly Sunny",
        detailedForecast: "Mostly sunny, with a high near 45.",
    };
    const hourlyPeriod = {
        ...period,
        name: "",
        endTime: "2026-12-22T10:00:00-06:00",
        detailedForecast: "",
    };
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        calls.push(url.href);
        assert.equal(url.hostname, "api.weather.gov");
        assert.equal(init.headers.Accept, "application/json");
        assert.equal(new Headers(init.headers).has("authorization"), false);
        assert.equal(new Headers(init.headers).has("cookie"), false);
        if (url.pathname === "/points/39.7456,-97.0892")
            return Response.json({
                properties: {
                    forecast:
                        "https://api.weather.gov/gridpoints/TOP/32,81/forecast",
                    forecastHourly:
                        "https://api.weather.gov/gridpoints/TOP/32,81/forecast/hourly",
                    timeZone: "America/Chicago",
                    relativeLocation: {
                        properties: { city: "Linn", state: "KS" },
                    },
                },
            });
        if (url.pathname === "/gridpoints/TOP/32,81/forecast")
            return Response.json({ properties: { periods: [period] } });
        if (url.pathname === "/gridpoints/TOP/32,81/forecast/hourly")
            return Response.json({
                properties: {
                    periods: [
                        hourlyPeriod,
                        {
                            ...hourlyPeriod,
                            startTime: "2026-12-22T10:00:00-06:00",
                            endTime: "2026-12-22T11:00:00-06:00",
                        },
                        {
                            ...hourlyPeriod,
                            startTime: "2026-12-22T11:00:00-06:00",
                            endTime: "2026-12-22T12:00:00-06:00",
                        },
                    ],
                },
            });
        throw new Error(`unexpected fetch ${url}`);
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "weather_forecast",
        arguments: { latitude: 39.74564, longitude: -97.08923, hours: 2 },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const forecast = JSON.parse(result.content[0].text);
    assert.deepEqual(forecast.location, {
        city: "Linn",
        state: "KS",
        latitude: 39.74564,
        longitude: -97.08923,
        timeZone: "America/Chicago",
    });
    assert.equal(forecast.daily.length, 1);
    assert.equal(forecast.daily[0].shortForecast, "Mostly Sunny");
    assert.equal(forecast.daily[0].precipitation_percent, 20);
    assert.equal(
        forecast.daily[0].detailedForecast,
        "Mostly sunny, with a high near 45.",
    );
    assert.equal(forecast.hourly.length, 2);
    assert.equal(forecast.hourly[1].startTime, "2026-12-22T10:00:00-06:00");
    assert.deepEqual(calls, [
        "https://api.weather.gov/points/39.7456,-97.0892",
        "https://api.weather.gov/gridpoints/TOP/32,81/forecast",
        "https://api.weather.gov/gridpoints/TOP/32,81/forecast/hourly",
    ]);

    calls.length = 0;
    const dailyOnly = await c.callTool({
        name: "weather_forecast",
        arguments: { latitude: 39.74564, longitude: -97.08923 },
    });
    assert.notEqual(dailyOnly.isError, true, JSON.stringify(dailyOnly));
    assert.equal("hourly" in JSON.parse(dailyOnly.content[0].text), false);
    assert.deepEqual(calls, [
        "https://api.weather.gov/points/39.7456,-97.0892",
        "https://api.weather.gov/gridpoints/TOP/32,81/forecast",
    ]);
});

test("weather forecast fails when the NWS response has no periods list", async (t) => {
    const calls = [];
    let payload = { properties: {} };
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        calls.push(url.pathname);
        if (url.pathname === "/points/39.7456,-97.0892")
            return Response.json({
                properties: {
                    forecast:
                        "https://api.weather.gov/gridpoints/TOP/32,81/forecast",
                    forecastHourly:
                        "https://api.weather.gov/gridpoints/TOP/32,81/forecast/hourly",
                },
            });
        if (url.pathname === "/gridpoints/TOP/32,81/forecast")
            return Response.json(payload);
        throw new Error(`unexpected fetch ${url}`);
    });
    const c = await client();
    t.after(() => c.close());
    for (const response of [
        { properties: {} },
        { properties: { periods: [] } },
        { properties: { periods: null } },
    ]) {
        payload = response;
        const result = await c.callTool({
            name: "weather_forecast",
            arguments: { latitude: 39.7456, longitude: -97.0892, hours: 1 },
        });
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.match(
            result.content[0].text,
            /did not include any forecast periods/,
        );
    }
    assert.deepEqual(calls, [
        "/points/39.7456,-97.0892",
        "/gridpoints/TOP/32,81/forecast",
        "/points/39.7456,-97.0892",
        "/gridpoints/TOP/32,81/forecast",
        "/points/39.7456,-97.0892",
        "/gridpoints/TOP/32,81/forecast",
    ]);
});

test("weather forecast refuses NWS forecast addresses outside api.weather.gov", async (t) => {
    const calls = [];
    let forecastUrl = "";
    let hourlyUrl = "";
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        calls.push(url.href);
        assert.equal(url.hostname, "api.weather.gov");
        if (url.pathname === "/points/39.7456,-97.0892")
            return Response.json({
                properties: {
                    forecast: forecastUrl,
                    forecastHourly: hourlyUrl,
                },
            });
        if (url.pathname === "/gridpoints/TOP/32,81/forecast")
            return Response.json({
                properties: {
                    periods: [
                        {
                            name: "Today",
                            startTime: "2026-12-22T09:00:00-06:00",
                            isDaytime: true,
                            temperature: 45,
                            temperatureUnit: "F",
                            shortForecast: "Mostly Sunny",
                        },
                    ],
                },
            });
        throw new Error(`unexpected fetch ${url}`);
    });
    const c = await client();
    t.after(() => c.close());
    const valid = "https://api.weather.gov/gridpoints/TOP/32,81/forecast";
    for (const bad of [
        "https://api.weather.gov.evil.example/gridpoints/TOP/32,81/forecast",
        "http://api.weather.gov/gridpoints/TOP/32,81/forecast",
        "https://api.weather.gov@evil.example/gridpoints/TOP/32,81/forecast",
        "not a url",
    ]) {
        forecastUrl = bad;
        hourlyUrl = `${valid}/hourly`;
        calls.length = 0;
        const result = await c.callTool({
            name: "weather_forecast",
            arguments: { latitude: 39.7456, longitude: -97.0892 },
        });
        assert.equal(result.isError, true, bad);
        assert.match(
            result.content[0].text,
            /outside https:\/\/api\.weather\.gov\//,
        );
        assert.deepEqual(calls, [
            "https://api.weather.gov/points/39.7456,-97.0892",
        ]);
    }
    forecastUrl = valid;
    hourlyUrl =
        "https://api.weather.gov.evil.example/gridpoints/TOP/32,81/forecast/hourly";
    calls.length = 0;
    const hourly = await c.callTool({
        name: "weather_forecast",
        arguments: { latitude: 39.7456, longitude: -97.0892, hours: 1 },
    });
    assert.equal(hourly.isError, true);
    assert.match(
        hourly.content[0].text,
        /outside https:\/\/api\.weather\.gov\//,
    );
    assert.deepEqual(calls, [
        "https://api.weather.gov/points/39.7456,-97.0892",
        valid,
    ]);
});

test("weather forecast explains NWS coverage and validates coordinates before I/O", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        calls += 1;
        assert.equal(new URL(input).pathname, "/points/0,0");
        assert.equal(init.headers.Accept, "application/json");
        return Response.json(
            { title: "Data Unavailable For Requested Point", status: 404 },
            { status: 404 },
        );
    });
    const c = await client();
    t.after(() => c.close());
    const outside = await c.callTool({
        name: "weather_forecast",
        arguments: { latitude: 0, longitude: 0 },
    });
    assert.equal(outside.isError, true);
    assert.match(outside.content[0].text, /no forecast for this point/);
    assert.equal(calls, 1);
    for (const arguments_ of [
        { latitude: 91, longitude: 0 },
        { latitude: -91, longitude: 0 },
        { latitude: 0, longitude: 181 },
        { latitude: 0, longitude: -181 },
        { latitude: 39, longitude: -97, hours: 0 },
        { latitude: 39, longitude: -97, hours: 49 },
        { latitude: 39, longitude: -97, hours: 1.5 },
    ]) {
        assert.equal(
            (
                await c.callTool({
                    name: "weather_forecast",
                    arguments: arguments_,
                })
            ).isError,
            true,
            JSON.stringify(arguments_),
        );
    }
    assert.equal(calls, 1);
});

test("lobsters_stories fetches hottest and tag feeds", async (t) => {
    const urls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        urls.push(String(url));
        return Response.json([
            {
                short_id: "abc123",
                title: "Minimalist Workers",
                url: "https://example.com/post",
                comments_url: "https://lobste.rs/s/abc123/minimalist_workers",
                score: 42,
                comment_count: 7,
                tags: ["web", "perf"],
                submitter_user: "alice",
                created_at: "2026-11-26T00:00:00.000Z",
            },
        ]);
    });
    const c = await client();
    const hottest = await c.callTool({
        name: "lobsters_stories",
        arguments: { list: "hottest", limit: 5 },
    });
    assert.equal(hottest.isError, undefined);
    const parsed = JSON.parse(hottest.content[0].text);
    assert.equal(parsed[0].short_id, "abc123");
    assert.equal(parsed[0].submitter, "alice");

    const tagged = await c.callTool({
        name: "lobsters_stories",
        arguments: { tag: "c++", limit: 3 },
    });
    assert.equal(tagged.isError, undefined);
    assert.deepEqual(urls, [
        "https://lobste.rs/hottest.json",
        "https://lobste.rs/t/c%2B%2B.json",
    ]);
    await c.close();
});

test("wikipedia_most_read fetches featured feed with explicit date, language, and limit", async (t) => {
    let seenUrl;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        seenUrl = new URL(input);
        assert.equal(seenUrl.hostname, "api.wikimedia.org");
        assert.equal(new Headers(init.headers).has("authorization"), false);
        assert.equal(new Headers(init.headers).has("cookie"), false);
        return Response.json({
            mostread: {
                date: "2026-02-28Z",
                articles: [
                    {
                        title: "Main_Page",
                        views: 5_000_000,
                    },
                    {
                        title: "Special:Search",
                        views: 1_000_000,
                    },
                    {
                        title: "Albert_Einstein",
                        normalizedtitle: "Albert Einstein",
                        views: 250_000,
                        description: "German-born theoretical physicist",
                        extract:
                            "Albert Einstein was a German-born theoretical physicist.",
                        content_urls: {
                            desktop: {
                                page: "https://de.wikipedia.org/wiki/Albert_Einstein",
                            },
                        },
                    },
                    {
                        title: "Quantenmechanik",
                        views: 120_000,
                        content_urls: {
                            desktop: {
                                page: "https://de.wikipedia.org/wiki/Quantenmechanik",
                            },
                        },
                    },
                    {
                        title: "Relativitätstheorie",
                        views: 90_000,
                    },
                ],
            },
        });
    });

    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "wikipedia_most_read",
        arguments: { date: "2026-02-28", language: "DE", limit: 2 },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    // The feed for day D carries the most-read list of D-1.
    assert.equal(seenUrl.pathname, "/feed/v1/wikipedia/de/featured/2026/03/01");
    const parsed = JSON.parse(result.content[0].text);
    assert.deepEqual(parsed, {
        date: "2026-02-28",
        language: "de",
        totalAvailable: 3,
        articles: [
            {
                rank: 1,
                title: "Albert Einstein",
                views: 250_000,
                description: "German-born theoretical physicist",
                extract:
                    "Albert Einstein was a German-born theoretical physicist.",
                url: "https://de.wikipedia.org/wiki/Albert_Einstein",
            },
            {
                rank: 2,
                title: "Quantenmechanik",
                views: 120_000,
                description: null,
                extract: null,
                url: "https://de.wikipedia.org/wiki/Quantenmechanik",
            },
        ],
    });
});

test("wikipedia_most_read falls back when today's feed has no mostread", async (t) => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000)
        .toISOString()
        .slice(0, 10);
    const pathFor = (iso) => {
        const [year, month, day] = iso.split("-");
        return `/feed/v1/wikipedia/en/featured/${year}/${month}/${day}`;
    };
    const seenPaths = [];
    t.mock.method(globalThis, "fetch", async (input) => {
        seenPaths.push(new URL(input).pathname);
        if (seenPaths.length === 1) return Response.json({});
        return Response.json({
            mostread: {
                date: "2026-12-05Z",
                articles: [
                    {
                        title: "Fallback",
                        views: 1234,
                        description: "A fallback article",
                        content_urls: {
                            desktop: {
                                page: "https://en.wikipedia.org/wiki/Fallback",
                            },
                        },
                    },
                ],
            },
        });
    });

    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "wikipedia_most_read",
        arguments: {},
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(seenPaths, [pathFor(today), pathFor(yesterday)]);
    assert.deepEqual(JSON.parse(result.content[0].text), {
        date: "2026-12-05",
        language: "en",
        totalAvailable: 1,
        articles: [
            {
                rank: 1,
                title: "Fallback",
                views: 1234,
                description: "A fallback article",
                extract: null,
                url: "https://en.wikipedia.org/wiki/Fallback",
            },
        ],
    });
});

test("wikipedia_most_read accepts the simple Wikipedia edition", async (t) => {
    let seenUrl;
    t.mock.method(globalThis, "fetch", async (input) => {
        seenUrl = new URL(input);
        return Response.json({});
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "wikipedia_most_read",
        arguments: { date: "2026-02-28", language: "simple" },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(
        seenUrl.pathname,
        "/feed/v1/wikipedia/simple/featured/2026/03/01",
    );
});

test("wikipedia_most_read rejects invalid date, language, and limit before fetch", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", () =>
        assert.fail("must not fetch"),
    );
    const c = await client();
    t.after(() => c.close());
    for (const args of [
        { date: "2026-02-30" },
        { date: "2026/03/15" },
        { date: "not-a-date" },
        { date: new Date().toISOString().slice(0, 10) },
        {
            date: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
        },
        { language: "../en" },
        { language: "english" },
        { language: "12" },
        { limit: 0 },
        { limit: 51 },
        { limit: 2.5 },
    ]) {
        const result = await c.callTool({
            name: "wikipedia_most_read",
            arguments: args,
        });
        assert.equal(result.isError, true, JSON.stringify(args));
    }
    assert.equal(stub.mock.callCount(), 0);
});

test("github_trending quotes the language and sends no credentials", async (t) => {
    let seen;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        seen = { url: new URL(input), headers: new Headers(init.headers) };
        return Response.json({
            items: [
                {
                    full_name: "octo/notebooks",
                    description: "Demo",
                    html_url: "https://github.com/octo/notebooks",
                    stargazers_count: 42,
                    forks_count: 3,
                    language: "Jupyter Notebook",
                    created_at: "2026-12-01T00:00:00Z",
                },
            ],
        });
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "github_trending",
        arguments: { language: "Jupyter Notebook", days: 3, sort: "forks" },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(seen.url.pathname, "/search/repositories");
    assert.match(
        seen.url.searchParams.get("q"),
        /^created:>\d{4}-\d{2}-\d{2} language:"Jupyter Notebook"$/,
    );
    assert.equal(seen.url.searchParams.get("sort"), "forks");
    assert.equal(seen.headers.get("authorization"), null);
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.count, 1);
    assert.equal(data.repositories[0].full_name, "octo/notebooks");
    assert.equal(data.repositories[0].stars, 42);
});

test("github_trending explains GitHub's keyless rate limit", async (t) => {
    t.mock.method(
        globalThis,
        "fetch",
        async () => new Response("rate limited", { status: 403 }),
    );
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({ name: "github_trending", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /10 searches a minute/);
});

test("earthquake_search excludes midnight of the day after end_date", async (t) => {
    const features = [
        ["last-ms", "2026-01-02T23:59:59.999Z"],
        ["next-day", "2026-01-03T00:00:00.000Z"],
    ].map(([id, time]) => ({
        id,
        geometry: { coordinates: [0, 0, 10] },
        properties: { time: Date.parse(time), mag: 5 },
    }));
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const end = Date.parse(url.searchParams.get("endtime"));
        // USGS includes events exactly at endtime.
        return Response.json({
            features: features.filter((event) => event.properties.time <= end),
        });
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "earthquake_search",
        arguments: { start_date: "2026-01-02", end_date: "2026-01-02" },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(
        JSON.parse(result.content[0].text).map((event) => event.id),
        ["last-ms"],
    );
});

test("earthquake_event accepts the official ids of major earthquakes", async (t) => {
    const id = "official20110311054624120_30";
    t.mock.method(globalThis, "fetch", async (input) => {
        assert.equal(new URL(input).searchParams.get("eventid"), id);
        return Response.json({
            id,
            geometry: { coordinates: [142.373, 38.297, 29] },
            properties: { time: Date.parse("2011-03-11T05:46:24Z"), mag: 9.1 },
        });
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "earthquake_event",
        arguments: { id },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(JSON.parse(result.content[0].text).id, id);
});

test("earthquake_event accepts longer historical catalogue identifiers", async (t) => {
    const id = "iscgemsup16957820";
    const feature = {
        id: "iscgem16957820",
        geometry: { coordinates: [160, 52, 35] },
        properties: {
            time: Date.parse("1904-06-25T14:45:39Z"),
            mag: 7.5,
            status: "reviewed",
        },
    };
    const stub = t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.hostname, "earthquake.usgs.gov");
        assert.equal(url.searchParams.get("eventid"), id);
        return Response.json(feature);
    });
    const c = await client();
    t.after(() => c.close());
    const result = await c.callTool({
        name: "earthquake_event",
        arguments: { id },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(JSON.parse(result.content[0].text).id, feature.id);
    for (const invalid of ["us12345", "us123456&x=1", "us" + "a".repeat(31)]) {
        const rejected = await c.callTool({
            name: "earthquake_event",
            arguments: { id: invalid },
        });
        assert.equal(rejected.isError, true);
    }
    assert.equal(stub.mock.callCount(), 1);
});

test("RSS links fall back to a permalink GUID only", () => {
    const { entries } = parseFeed(
        `<rss version="2.0"><channel><title>Example</title>
          <item><title>Default</title><guid>https://example.org/a</guid></item>
          <item><title>Explicit</title><guid isPermaLink="true">https://example.org/b</guid></item>
          <item><title>Opaque</title><guid isPermaLink="false">https://example.org/c</guid></item>
          <item><title>Relative</title><guid>posts/d</guid></item>
          <item><title>Other protocol</title><guid>urn:example:e</guid></item>
          <item><title>Explicit link</title><link>https://example.org/f</link><guid>https://example.org/g</guid></item>
        </channel></rss>`,
        "https://example.org/feed",
        6,
    );
    assert.deepEqual(
        entries.map(({ link }) => link),
        [
            "https://example.org/a",
            "https://example.org/b",
            undefined,
            undefined,
            undefined,
            "https://example.org/f",
        ],
    );
});

test("feed links skip empty or non-http candidates", () => {
    const atom = parseFeed(
        "<feed xmlns='http://www.w3.org/2005/Atom'><title>Atom</title><link rel='alternate'/><link rel='alternate' href=''/><link rel='alternate' href='/ok'/><entry><title>First</title><link/><link href='/first'/></entry></feed>",
        "https://example.com/feed",
        1,
    );
    assert.equal(atom.link, "https://example.com/ok");
    assert.equal(atom.entries[0].link, "https://example.com/first");
    const rss = parseFeed(
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>RSS</title><link/><atom:link rel="alternate" href="/ok"/><item><title>One</title><link/></item></channel></rss>',
        "https://example.com/feed",
        1,
    );
    assert.equal(rss.link, "https://example.com/ok");
});
