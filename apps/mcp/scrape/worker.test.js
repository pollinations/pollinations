import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { MCP_USAGE_HEADERS } from "../../../shared/registry/mcp.ts";
import {
    cssExtract,
    isBotBlocked,
    looksLikeLoginWall,
    parseFile,
    rankBySimilarity,
    regexExtract,
} from "./extract.js";
import { createWorker } from "./worker.js";

afterEach(() => mock.restoreAll());

const ARTICLE = `<html><head><title>Hello</title><meta name="description" content="d"></head><body><nav>menu</nav><article><h1>Heading</h1>${"<p>Real article text that is long enough to count as content.</p>".repeat(
    5,
)}<a href="/more">more</a><a href="https://other.org/x">x</a></article></body></html>`;

// Routes the Worker's outbound fetches; `routes` maps a URL prefix to a
// function returning a Response. Records every call.
function mockFetch(routes) {
    const calls = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push({ url, init });
        for (const [prefix, respond] of Object.entries(routes)) {
            if (url.startsWith(prefix)) return respond(url, init);
        }
        return new Response("not routed", { status: 404 });
    });
    return calls;
}

function harness({
    html = ARTICLE,
    gotoError,
    frames = [],
    artifactBytes = 4,
} = {}) {
    const state = { launches: 0, closed: 0, goto: [], evaluated: [] };
    const worker = createWorker({
        launch: async () => {
            state.launches += 1;
            return {
                newPage: async () => ({
                    setUserAgent: async () => {},
                    goto: async (url) => {
                        if (gotoError) throw new Error(gotoError);
                        state.goto.push(url);
                    },
                    waitForSelector: async (selector) => {
                        state.waited = selector;
                    },
                    evaluate: async (code) => state.evaluated.push(code),
                    content: async () => html,
                    mainFrame: () => "main",
                    frames: () => ["main", ...frames],
                    screenshot: async () =>
                        new Uint8Array(artifactBytes).fill(65),
                    pdf: async () => new Uint8Array(artifactBytes).fill(66),
                    close: async () => {},
                }),
                close: async () => {
                    state.closed += 1;
                },
            };
        },
    });
    return { state, worker };
}

async function connect(
    { worker },
    headers = { authorization: "Bearer sk_caller" },
) {
    const responses = [];
    const client = new Client(
        { name: "scrape-test", version: "1" },
        { capabilities: {} },
    );
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://scrape.internal"), {
            fetch: async (input, init) => {
                const request = new Request(input, init);
                for (const [name, value] of Object.entries(headers)) {
                    request.headers.set(name, value);
                }
                const response = await worker.fetch(request, {
                    POLLINATIONS_BASE_URL: "https://gen.test",
                });
                responses.push(response.clone());
                return response;
            },
        }),
    );
    return { client, responses };
}

const data = (result) => {
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
};
const call = (client, name, args) => client.callTool({ name, arguments: args });
const usage = ({ responses }) => responses.at(-1).headers;

test("extract helpers detect bot blocks and login walls, and ignore long articles that mention logging in", () => {
    assert.equal(isBotBlocked("<html>" + "x".repeat(2000), 403), true);
    assert.equal(isBotBlocked("<html>Just a moment...</html>", 200), true);
    assert.equal(isBotBlocked(ARTICLE, 200), false);
    assert.equal(looksLikeLoginWall("Log in to X to continue"), true);
    assert.equal(
        looksLikeLoginWall(`please log in to continue ${"word ".repeat(2000)}`),
        false,
    );
});

test("cssExtract reads base selectors, attributes, nested objects and lists", () => {
    const html =
        '<div class="c"><h2>One</h2><a href="/1">l</a><ul><li>a</li><li>b</li></ul></div><div class="c"><h2>Two</h2></div>';
    assert.deepEqual(
        cssExtract(html, {
            baseSelector: ".c",
            fields: [
                { name: "title", selector: "h2", type: "text" },
                {
                    name: "href",
                    selector: "a",
                    type: "attribute",
                    attribute: "href",
                },
                { name: "items", selector: "li", type: "list" },
            ],
        }),
        [
            { title: "One", href: "/1", items: ["a", "b"] },
            { title: "Two", href: null, items: [] },
        ],
    );
});

test("regexExtract dedupes, decodes URL entities and expands all", () => {
    const found = regexExtract(
        'a@b.co a@b.co <a href="https://x.org/?a=1&amp;b=2">',
        ["email", "url"],
    );
    assert.deepEqual(found, [
        { label: "email", value: "a@b.co", span: [0, 6] },
        { label: "url", value: "https://x.org/?a=1&b=2", span: [23, 49] },
    ]);
    assert.deepEqual(
        regexExtract("1.2.3.4 999.1.1.1 256.1.1.1", ["ip"]).map((m) => m.value),
        ["1.2.3.4"],
    );
    assert.ok(regexExtract("2026-01-02 #tag", ["all"]).length >= 2);
});

test("rankBySimilarity keeps the five closest passages at or above 0.3", () => {
    const chunks = ["a", "b", "c", "d", "e", "f", "g"];
    const vectors = [
        [1, 0],
        [0.9, 0.1],
        [0.8, 0.6],
        [0.7, 0.7],
        [0.6, 0.8],
        [0.5, 0.9],
        [0, 1],
    ];
    const ranked = rankBySimilarity([1, 0], chunks, vectors);
    assert.deepEqual(
        ranked.map(({ text }) => text),
        ["a", "b", "c", "d", "e"],
    );
});

test("parseFile parses JSON and YAML, detects text types and extracts presets", () => {
    assert.deepEqual(parseFile('{"a":1}', "text").parsed, { a: 1 });
    assert.equal(parseFile('{"a":1}', "text").content, null);
    assert.deepEqual(parseFile("a: 1\nb: [2]", "yaml").parsed, {
        a: 1,
        b: [2],
    });
    assert.equal(parseFile("def f(): pass", "text").detectedType, "code");
    assert.equal(parseFile("2026-01-02 boom", "text").detectedType, "log");
    assert.match(parseFile("{bad", "json").parseError, /./);
    assert.deepEqual(
        parseFile("mail a@b.co", "text", ["email"]).extractedPatterns,
        [{ label: "email", value: "a@b.co", span: [5, 11] }],
    );
});

test("scrape reads a page with a plain fetch, drops page chrome, and starts no browser", async () => {
    const calls = mockFetch({
        "https://site.test": () => new Response(ARTICLE),
    });
    const h = harness();
    const c = await connect(h);
    const result = data(
        await call(c.client, "scrape", {
            url: "https://site.test/a",
            includeLinks: true,
        }),
    );

    assert.equal(result.fetcher, "fetch");
    assert.equal(result.title, "Hello");
    assert.match(result.markdown, /Real article text/);
    assert.doesNotMatch(result.markdown, /menu/);
    assert.deepEqual(result.links, {
        internal: ["https://site.test/more"],
        external: ["https://other.org/x"],
    });
    assert.equal(result.metadata.description, "d");
    assert.equal(h.state.launches, 0);
    assert.equal(calls.length, 1);
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.adjustmentUnits), "0");
    assert.equal(
        usage(c).get(MCP_USAGE_HEADERS.adjustmentId),
        "scrape.browser_run.v1",
    );
});

test("a bot-blocked fetch falls to Jina, then to the browser, which is billed", async () => {
    mockFetch({
        "https://site.test": () => new Response("blocked", { status: 403 }),
        "https://r.jina.ai/": () => new Response("Log in to X to continue"),
    });
    const h = harness();
    const c = await connect(h);
    const result = data(
        await call(c.client, "scrape", { url: "https://site.test/a" }),
    );

    assert.equal(result.fetcher, "browser");
    assert.deepEqual(h.state.goto, ["https://site.test/a"]);
    assert.equal(h.state.launches, 1);
    assert.equal(h.state.closed, 1);
    assert.ok(Number(usage(c).get(MCP_USAGE_HEADERS.adjustmentUnits)) >= 0);
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.status), "200");
});

test("a login wall seen even by the browser is a failure, not content", async () => {
    mockFetch({
        "https://site.test": () => new Response("blocked", { status: 403 }),
        "https://r.jina.ai/": () => new Response("", { status: 500 }),
    });
    const h = harness({
        html: "<html><body>Please log in to continue</body></html>",
    });
    const c = await connect(h);
    const result = await call(c.client, "scrape", {
        url: "https://site.test/a",
    });

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /login or blocked automated access/);
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.status), "403");
    assert.equal(h.state.closed, 1);
});

test("waitFor and jsCode force the browser and run in the page", async () => {
    const calls = mockFetch({});
    const h = harness();
    const c = await connect(h);
    data(
        await call(c.client, "scrape", {
            url: "https://site.test/a",
            waitFor: "#app",
            jsCode: "window.scrollTo(0, 1e6)",
        }),
    );
    assert.equal(calls.length, 0);
    assert.equal(h.state.waited, "#app");
    // The default overlay removal runs first, the caller's script last.
    assert.equal(h.state.evaluated.length, 2);
    assert.equal(h.state.evaluated[1], "window.scrollTo(0, 1e6)");
});

// A browser leg that never settles must be cut off at the tool's own budget:
// page.evaluate/page.content/frame.content have no per-call timeout, so the
// CDP protocol default (~180 s) would otherwise pin the shared session.
function wedgeHarness({ evaluate, frameContent }) {
    let closedPages = 0;
    const state = { launches: 0, closed: 0 };
    const worker = createWorker({
        launch: async () => {
            state.launches += 1;
            return {
                newPage: async () => ({
                    setUserAgent: async () => {},
                    goto: async () => {},
                    waitForSelector: async () => {},
                    evaluate: evaluate ?? (async () => {}),
                    content: async () =>
                        "<html><body>never reached</body></html>",
                    mainFrame: () => "main",
                    frames: () =>
                        frameContent
                            ? [
                                  "main",
                                  {
                                      url: () => "https://frame.test/embed",
                                      content: frameContent,
                                  },
                              ]
                            : ["main"],
                    screenshot: async () => new Uint8Array(4).fill(65),
                    pdf: async () => new Uint8Array(4).fill(66),
                    close: async () => {
                        closedPages += 1;
                    },
                }),
                close: async () => {
                    state.closed += 1;
                },
            };
        },
    });
    return { state, worker, closedPages: () => closedPages };
}

test("a jsCode script that never settles is cut off at the tool timeout, not pinned to the CDP default", async () => {
    mockFetch({});
    const h = wedgeHarness({ evaluate: () => new Promise(() => {}) });
    const c = await connect(h);
    const started = Date.now();
    const result = await call(c.client, "scrape", {
        url: "https://site.test/a",
        jsCode: "while (true) {}",
        timeoutSeconds: 1,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5_000, `settled in ${elapsed}ms (expected ~1s)`);
    assert.equal(result.isError, true);
    assert.match(
        result.content[0].text,
        /Timeout after 1s - the page script, frames or artifacts never finished/,
    );
    assert.equal(
        h.closedPages(),
        1,
        "the page is closed so the session is freed",
    );
    assert.equal(h.state.closed, 1);
    // The seconds actually held are still billed, on a 504 receipt.
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.status), "504");
});

test("a wedged iframe read is cut off at the tool timeout too", async () => {
    mockFetch({});
    const h = wedgeHarness({
        frameContent: () => new Promise(() => {}),
    });
    const c = await connect(h);
    const started = Date.now();
    const result = await call(c.client, "scrape", {
        url: "https://site.test/a",
        processIframes: true,
        timeoutSeconds: 1,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5_000, `settled in ${elapsed}ms (expected ~1s)`);
    assert.equal(result.isError, true);
    assert.match(
        result.content[0].text,
        /Timeout after 1s - the page script, frames or artifacts never finished/,
    );
    assert.equal(h.closedPages(), 1);
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.status), "504");
});

test("a browser that cannot start is reported as unavailable", async () => {
    mockFetch({ "https://site.test": () => new Response("", { status: 503 }) });
    const worker = createWorker({
        launch: async () => {
            throw new Error("Rate limit exceeded");
        },
    });
    const c = await connect({ worker });
    const result = await call(c.client, "scrape", {
        url: "https://site.test",
        render: "browser",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Renderer unavailable/);
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.status), "503");
});

test("x.com posts are read through fxtwitter instead of the login wall", async () => {
    const calls = mockFetch({
        "https://api.fxtwitter.com/": () =>
            Response.json({
                code: 200,
                tweet: {
                    text: "hello world",
                    author: { screen_name: "jack", name: "Jack" },
                    likes: 1234,
                },
            }),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "scrape", { url: "https://x.com/jack/status/20" }),
    );
    assert.equal(result.fetcher, "fxtwitter");
    assert.match(result.markdown, /Post by Jack \(@jack\)/);
    assert.match(result.markdown, /Likes: 1,234/);
    assert.equal(calls[0].url, "https://api.fxtwitter.com/jack/status/20");
});

test("non-http URLs are refused", async () => {
    mockFetch({});
    const c = await connect(harness());
    const result = await call(c.client, "scrape", {
        url: "file:///etc/passwd",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /must include http/);
});

test("extract calls Gen with the caller's own key, maps complexity to a model and bounds the page text", async () => {
    const calls = mockFetch({
        "https://site.test": () =>
            new Response(
                `<html><body><p>${"word ".repeat(10_000)}</p></body></html>`,
            ),
        "https://gen.test/v1/chat/completions": () =>
            Response.json({
                choices: [
                    { message: { content: '```json\n{"price": 5}\n```' } },
                ],
            }),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "extract", {
            url: "https://site.test",
            instruction: "the price",
            schema: { type: "object" },
            complexity: "low",
        }),
    );
    assert.deepEqual(result.extracted, { price: 5 });
    const gen = calls.find(({ url }) => url.includes("gen.test"));
    assert.equal(gen.init.headers.Authorization, "Bearer sk_caller");
    const body = JSON.parse(gen.init.body);
    assert.equal(body.model, "openai/gpt-6-luna");
    assert.equal(body.temperature, 0);
    assert.match(body.messages[1].content, /Instruction: the price/);
    assert.match(body.messages[1].content, /"type":"object"/);
    assert.ok(body.messages[1].content.length < 24_500);
});

test("extract without a caller key fails before any model call, and a Gen error status is passed on", async () => {
    const calls = mockFetch({
        "https://site.test": () => new Response(ARTICLE),
        "https://gen.test": () => new Response("no pollen", { status: 402 }),
    });
    const anonymous = await connect(harness(), {});
    const refused = await call(anonymous.client, "extract", {
        url: "https://site.test",
        instruction: "x",
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /needs a Pollinations API key/);
    assert.ok(!calls.some(({ url }) => url.includes("gen.test")));

    const c = await connect(harness());
    const poor = await call(c.client, "extract", {
        url: "https://site.test",
        instruction: "x",
    });
    assert.equal(poor.isError, true);
    assert.match(poor.content[0].text, /HTTP 402/);
    assert.equal(usage(c).get(MCP_USAGE_HEADERS.status), "402");
});

test("css_extract returns rows, and retries an empty static page once in the browser", async () => {
    mockFetch({
        "https://site.test": () => new Response(ARTICLE),
    });
    const rendered = `<html><body>${'<div class="row"><b>js</b></div>'.repeat(30)}</body></html>`;
    const h = harness({ html: rendered });
    const c = await connect(h);
    const schema = {
        baseSelector: ".row",
        fields: [{ name: "v", selector: "b", type: "text" }],
    };
    const result = data(
        await call(c.client, "css_extract", {
            url: "https://site.test",
            schema,
        }),
    );
    assert.equal(result.fetcher, "browser");
    assert.equal(result.extracted.length, 30);
    assert.equal(h.state.launches, 1);

    mockFetch({ "https://site.test": () => new Response(ARTICLE) });
    const empty = harness({ html: ARTICLE });
    const none = data(
        await call((await connect(empty)).client, "css_extract", {
            url: "https://site.test",
            schema,
        }),
    );
    assert.equal(none.extractionEmpty, true);
    assert.deepEqual(none.extracted, []);
});

test("semantic ranks passages by embedding similarity through the caller's key", async () => {
    const para = (word) => `${word} `.repeat(25);
    const page = `<html><body><p>${para("cats")}</p><p>${para("tax")}</p><p>short</p></body></html>`;
    const calls = mockFetch({
        "https://site.test": () => new Response(page),
        "https://gen.test/v1/embeddings": () =>
            Response.json({
                data: [
                    { embedding: [1, 0] },
                    { embedding: [0.9, 0.1] },
                    { embedding: [0, 1] },
                ],
            }),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "semantic", {
            url: "https://site.test",
            query: "pets",
        }),
    );
    assert.equal(result.extracted.length, 1);
    assert.match(result.extracted[0].text, /^cats/);
    const body = JSON.parse(calls.at(-1).init.body);
    assert.equal(body.input[0], "pets");
    assert.equal(body.input.length, 3);
});

test("regex defaults to email, url and phone over the page HTML", async () => {
    mockFetch({
        "https://site.test": () =>
            new Response(
                `<html><body>${ARTICLE}<p>write to me@x.org</p></body></html>`,
            ),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "regex", { url: "https://site.test" }),
    );
    assert.ok(
        result.extracted.some(
            ({ label, value }) => label === "email" && value === "me@x.org",
        ),
    );
});

test("multi takes at most 10 URLs, shares one browser, and reports a failed URL as a result", async () => {
    mockFetch({
        "https://ok.test": () => new Response(ARTICLE),
        "https://bad.test": () => new Response("blocked", { status: 403 }),
        "https://r.jina.ai/": () => new Response("", { status: 500 }),
    });
    const h = harness({
        html: "<html><body>Please log in to continue</body></html>",
    });
    const c = await connect(h);
    const tooMany = await call(c.client, "multi", {
        urls: Array.from({ length: 11 }, (_, i) => `https://ok.test/${i}`),
    });
    assert.equal(tooMany.isError, true);

    const result = data(
        await call(c.client, "multi", {
            urls: [
                "https://ok.test/1",
                "https://bad.test/1",
                "https://bad.test/2",
            ],
        }),
    );
    assert.equal(result.succeeded, 1);
    assert.equal(result.failed, 2);
    assert.equal(result.success, true);
    assert.match(result.results[1].error, /login or blocked/);
    assert.equal(h.state.launches, 1);
    assert.equal(h.state.closed, 1);
});

test("multi cuts an oversized item and omits late results past the response limit", async () => {
    mockFetch({
        "https://big.test": () =>
            new Response(
                `<html><body><p>${"x ".repeat(8_000)}</p></body></html>`,
            ),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "multi", {
            urls: Array.from({ length: 4 }, (_, i) => `https://big.test/${i}`),
        }),
    );
    assert.equal(result.results[0].outputTruncated, true);
    assert.ok(result.results[0].originalOutputChars > 12_000);
    assert.ok(JSON.stringify(result).length <= 48_000);
});

test("fetch_file detects the type from the URL and parse_file runs a model over text, keeping a model error beside the parse", async () => {
    mockFetch({
        "https://files.test/a.yaml": () => new Response("a: 1"),
        "https://gen.test": () => new Response("down", { status: 500 }),
    });
    const c = await connect(harness());
    const fetched = data(
        await call(c.client, "fetch_file", {
            url: "https://files.test/a.yaml",
        }),
    );
    assert.equal(fetched.detectedType, "yaml");
    assert.deepEqual(fetched.parsed, { a: 1 });

    const parsed = data(
        await call(c.client, "parse_file", {
            content: '{"k": "v"}',
            instruction: "the key",
        }),
    );
    assert.deepEqual(parsed.parsed, { k: "v" });
    assert.match(parsed.llmError, /HTTP 500/);
});

test("a PDF is refused as binary instead of returned as garbage text", async () => {
    mockFetch({
        "https://site.test": () =>
            new Response("%PDF-1.7 binary", {
                headers: { "content-type": "application/pdf" },
            }),
    });
    const h = harness();
    const c = await connect(h);
    const result = await call(c.client, "scrape", {
        url: "https://site.test/a.pdf",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /application\/pdf.*binary/);
    assert.equal(h.state.launches, 0);
});

test("a page in a declared non-UTF-8 charset is decoded with it", async () => {
    const body = `<html><head><title>Café</title></head><body><article>${"<p>Café au lait is a long enough sentence for content.</p>".repeat(5)}</article></body></html>`;
    const bytes = Uint8Array.from(body, (ch) => ch.charCodeAt(0));
    mockFetch({
        "https://site.test": () =>
            new Response(bytes, {
                headers: { "content-type": "text/html; charset=iso-8859-1" },
            }),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "scrape", { url: "https://site.test/" }),
    );
    assert.equal(result.title, "Café");
});

test("extract fails when any item of a list result carries an error", async () => {
    mockFetch({
        "https://site.test": () => new Response(ARTICLE),
        "https://gen.test/v1/chat/completions": () =>
            Response.json({
                choices: [
                    { message: { content: '[{"a":1},{"error":"no data"}]' } },
                ],
            }),
    });
    const c = await connect(harness());
    const result = await call(c.client, "extract", {
        url: "https://site.test",
        instruction: "x",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no data/);
});

test("cssExtract reads a list field without a selector from the element itself", () => {
    const rows = cssExtract('<ul><li class="i">a</li></ul>', {
        baseSelector: ".i",
        fields: [{ name: "all", type: "list" }],
    });
    assert.deepEqual(rows, [{ all: ["a"] }]);
});

test("x.com goes through fxtwitter first even when links or HTML are requested", async () => {
    const calls = mockFetch({
        "https://api.fxtwitter.com/": () =>
            Response.json({
                code: 200,
                tweet: { text: "hi", author: { screen_name: "jack" } },
            }),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "scrape", {
            url: "https://twitter.com/jack/status/20",
            includeLinks: true,
            format: "html",
        }),
    );
    assert.equal(result.fetcher, "fxtwitter");
    assert.equal(calls.length, 1);
});

test("a blocked first header profile is retried with the second before Jina", async () => {
    const calls = mockFetch({
        "https://site.test": (_url, init) =>
            /Firefox/.test(init.headers["User-Agent"])
                ? new Response(ARTICLE)
                : new Response("denied", { status: 403 }),
    });
    const c = await connect(harness());
    const result = data(
        await call(c.client, "scrape", { url: "https://site.test/a" }),
    );
    assert.equal(result.fetcher, "fetch");
    assert.equal(calls.length, 2);
    assert.ok(calls[0].init.headers["Sec-Fetch-Mode"]);
});

test("screenshot and pdf use the browser and return base64, dropping an oversized artifact", async () => {
    mockFetch({});
    const c = await connect(harness());
    const result = data(
        await call(c.client, "scrape", {
            url: "https://site.test/a",
            screenshot: true,
            pdf: true,
        }),
    );
    assert.equal(result.fetcher, "browser");
    assert.equal(result.screenshotBase64, "QUFBQQ==");
    assert.equal(result.pdfBase64, "QkJCQg==");

    const big = harness({ artifactBytes: 3 * 1024 * 1024 + 1 });
    const omitted = data(
        await call((await connect(big)).client, "scrape", {
            url: "https://site.test/a",
            screenshot: true,
        }),
    );
    assert.equal(omitted.screenshotBase64, undefined);
    assert.match(omitted.screenshotOmitted, /larger than/);
});

test("processIframes appends iframe bodies; removeOverlays=false skips the cleanup script", async () => {
    mockFetch({});
    const h = harness({
        frames: [
            {
                url: () => "https://embed.test/f",
                content: async () =>
                    "<html><body><p>Inside the frame</p></body></html>",
            },
        ],
    });
    const c = await connect(h);
    const result = data(
        await call(c.client, "scrape", {
            url: "https://site.test/a",
            processIframes: true,
            scrollFullPage: true,
            removeOverlays: false,
        }),
    );
    assert.match(result.markdown, /Inside the frame/);
    // Only the scroll script ran.
    assert.equal(h.state.evaluated.length, 1);
});

test("contentFilter bm25 keeps query-relevant blocks, pruning drops link-heavy ones, bm25 needs a query", async () => {
    const html = `<html><body><h1>T</h1><p>${"Cats purr and sleep all day in the sun. ".repeat(3)}</p><p>${"Taxes are due in April every single year. ".repeat(3)}</p><p><a href="http://x.test/1">aa</a> <a href="http://x.test/2">bb</a></p></body></html>`;
    mockFetch({ "https://site.test": () => new Response(html) });
    const c = await connect(harness());
    const bm = data(
        await call(c.client, "scrape", {
            url: "https://site.test/a",
            contentFilter: "bm25",
            filterQuery: "taxes April",
        }),
    );
    assert.match(bm.markdown, /Taxes/);
    assert.doesNotMatch(bm.markdown, /Cats/);
    const pruned = data(
        await call(c.client, "scrape", {
            url: "https://site.test/a",
            contentFilter: "pruning",
        }),
    );
    assert.match(pruned.markdown, /Cats/);
    assert.doesNotMatch(pruned.markdown, /x\.test/);
    const bad = await call(c.client, "scrape", {
        url: "https://site.test/a",
        contentFilter: "bm25",
    });
    assert.equal(bad.isError, true);
});

test("multi applies regex, css and semantic strategies per URL and rejects mixed strategies", async () => {
    mockFetch({
        "https://site.test": () =>
            new Response(ARTICLE.replace("more", "mail me a@b.co")),
        "https://gen.test/v1/embeddings": () =>
            Response.json({
                data: [{ embedding: [1, 0] }, { embedding: [1, 0] }],
            }),
    });
    const c = await connect(harness());
    const regex = data(
        await call(c.client, "multi", {
            urls: ["https://site.test/a"],
            patterns: ["email"],
        }),
    );
    assert.match(JSON.stringify(regex.results[0].extracted), /a@b\.co/);
    const css = data(
        await call(c.client, "multi", {
            urls: ["https://site.test/a"],
            cssSchema: {
                baseSelector: "h1",
                fields: [{ name: "h", type: "text" }],
            },
        }),
    );
    assert.match(JSON.stringify(css.results[0].extracted), /Heading/);
    const semantic = data(
        await call(c.client, "multi", {
            urls: ["https://site.test/a"],
            query: "article",
        }),
    );
    assert.equal(semantic.results[0].success, true);
    const mixed = await call(c.client, "multi", {
        urls: ["https://site.test/a"],
        patterns: ["email"],
        query: "x",
    });
    assert.equal(mixed.isError, true);
});
