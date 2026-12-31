import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

async function client() {
    const connection = new Client({ name: "test", version: "1.0.0" });
    await connection.connect(
        new StreamableHTTPClientTransport(new URL("https://filings.invalid/"), {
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

const TICKERS = {
    fields: ["cik", "name", "ticker", "exchange"],
    data: [
        [320193, "Apple Inc.", "AAPL", "Nasdaq"],
        [789019, "MICROSOFT CORP", "MSFT", "Nasdaq"],
        [2488, "ADVANCED MICRO DEVICES INC", "AMD", "Nasdaq"],
    ],
};

const SUBMISSIONS = {
    cik: "0000320193",
    name: "Apple Inc.",
    tickers: ["AAPL"],
    exchanges: ["Nasdaq"],
    entityType: "operating",
    sic: "3571",
    sicDescription: "Electronic Computers",
    fiscalYearEnd: "0925",
    stateOfIncorporation: "CA",
    filings: {
        recent: {
            accessionNumber: [
                "0000320193-25-000108",
                "0000320193-25-000099",
                "0000320193-25-000090",
            ],
            form: ["10-K", "10-Q", "8-K"],
            filingDate: ["2025-10-31", "2025-08-01", "2025-07-15"],
            reportDate: ["2025-09-27", "2025-06-28", ""],
            primaryDocument: [
                "aapl-20250927.htm",
                "xslF345X06/aapl-20250628.htm",
                "aapl-20250715.htm",
            ],
            isXBRL: [true, true, false],
            size: [1500000, 900000, 20000],
        },
    },
};

const CONCEPT = {
    cik: 320193,
    entityName: "Apple Inc.",
    label: "Assets",
    description: "Total assets.",
    units: {
        USD: [
            {
                end: "2023-09-30",
                val: 352583000000,
                fy: 2023,
                fp: "FY",
                form: "10-K",
                filed: "2023-10-27",
            },
            {
                end: "2024-09-28",
                val: 364980000000,
                fy: 2024,
                fp: "FY",
                form: "10-K",
                filed: "2024-11-01",
            },
            {
                end: "2025-09-27",
                val: 359241000000,
                fy: 2025,
                fp: "FY",
                form: "10-K",
                filed: "2025-10-31",
                frame: "CY2025Q3I",
            },
        ],
        shares: [
            {
                end: "2025-10-24",
                val: 14675000000,
                fy: 2025,
                fp: "FY",
                form: "10-K",
                filed: "2025-10-31",
            },
        ],
    },
};

const EFTS = {
    hits: {
        total: { value: 2, relation: "eq" },
        hits: [
            {
                _id: "0000950170-25-029134:yumc-ex21_1.htm",
                _source: {
                    adsh: "0000950170-25-029134",
                    form: "10-K",
                    file_date: "2025-02-27",
                    display_names: [
                        "Yum China Holdings, Inc.  (YUMC)  (CIK 0001673358)",
                    ],
                    ciks: ["0001673358"],
                    period_ending: "2024-12-31",
                    file_type: "EX-21.1",
                },
            },
        ],
    },
};

function secFetch(t, overrides = {}) {
    return t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(new Headers(init.headers).has("authorization"), false);
        assert.equal(new Headers(init.headers).has("cookie"), false);
        assert.ok(
            String(init.headers["User-Agent"]).startsWith(
                "Pollinations-Filings/",
            ),
        );
        assert.ok(init.signal instanceof AbortSignal);
        if (overrides.status)
            return new Response("no", { status: overrides.status });
        if (url.hostname === "www.sec.gov") return Response.json(TICKERS);
        if (url.pathname.startsWith("/submissions/"))
            return Response.json(SUBMISSIONS);
        if (url.pathname.startsWith("/api/xbrl/companyconcept/")) {
            if (url.pathname.endsWith("/Nope.json"))
                return new Response("no", { status: 404 });
            return Response.json(CONCEPT);
        }
        if (url.hostname === "efts.sec.gov") return Response.json(EFTS);
        return new Response("no", { status: 404 });
    });
}

test("exposes four SEC tools over the MCP transport and stays private", async () => {
    const c = await client();
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), [
        "company_concept",
        "company_filings",
        "company_search",
        "filing_search",
    ]);
    await c.close();
    assert.equal(
        (await worker.fetch(new Request("https://filings.invalid/health")))
            .status,
        404,
    );
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url)),
    );
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
    assert.equal(config.name, "pollinations-filings-mcp");
});

test("company_search puts an exact ticker before name matches", async (t) => {
    secFetch(t);
    const c = await client();
    t.after(() => c.close());
    const exact = JSON.parse(
        (
            await c.callTool({
                name: "company_search",
                arguments: { query: "aapl" },
            })
        ).content[0].text,
    );
    assert.deepEqual(exact.companies, [
        {
            cik: "0000320193",
            name: "Apple Inc.",
            ticker: "AAPL",
            exchange: "Nasdaq",
        },
    ]);
    const named = JSON.parse(
        (
            await c.callTool({
                name: "company_search",
                arguments: { query: "micro" },
            })
        ).content[0].text,
    );
    assert.deepEqual(
        named.companies.map((row) => row.ticker),
        ["MSFT", "AMD"],
    );
    assert.equal(named.total, 2);
});

test("company_filings resolves a ticker, zips the feed and builds Archives URLs", async (t) => {
    secFetch(t);
    const c = await client();
    t.after(() => c.close());
    const result = JSON.parse(
        (
            await c.callTool({
                name: "company_filings",
                arguments: { ticker: "AAPL" },
            })
        ).content[0].text,
    );
    assert.equal(result.cik, "0000320193");
    assert.equal(result.name, "Apple Inc.");
    assert.equal(result.sic_description, "Electronic Computers");
    assert.equal(result.total_filings, 3);
    assert.deepEqual(result.filings[0], {
        accession_number: "0000320193-25-000108",
        form: "10-K",
        filed: "2025-10-31",
        report_date: "2025-09-27",
        primary_document: "aapl-20250927.htm",
        url: "https://www.sec.gov/Archives/edgar/data/320193/000032019325000108/aapl-20250927.htm",
        is_xbrl: true,
        size_bytes: 1500000,
    });
    // The xsl/ rendering prefix is not part of the archived document path.
    assert.equal(
        result.filings[1].url,
        "https://www.sec.gov/Archives/edgar/data/320193/000032019325000099/aapl-20250628.htm",
    );
    const annual = JSON.parse(
        (
            await c.callTool({
                name: "company_filings",
                arguments: { ticker: "AAPL", forms: ["10-K"], limit: 10 },
            })
        ).content[0].text,
    );
    assert.equal(annual.total_filings, 1);
    assert.equal(annual.filings[0].form, "10-K");
});

test("company_concept pads the CIK and returns newest values first", async (t) => {
    const paths = [];
    const stub = secFetch(t);
    stub.mock.mockImplementation(async (input) => {
        const url = new URL(input);
        paths.push(url.pathname);
        if (url.hostname === "www.sec.gov") return Response.json(TICKERS);
        if (url.pathname.endsWith("/Nope.json"))
            return new Response("no", { status: 404 });
        return Response.json(CONCEPT);
    });
    const c = await client();
    t.after(() => c.close());
    const result = JSON.parse(
        (
            await c.callTool({
                name: "company_concept",
                arguments: { cik: "320193", concept: "Assets", limit: 2 },
            })
        ).content[0].text,
    );
    assert.deepEqual(paths, [
        "/api/xbrl/companyconcept/CIK0000320193/us-gaap/Assets.json",
    ]);
    assert.equal(result.unit, "USD");
    assert.equal(result.total_values, 3);
    assert.equal(result.values[0].end, "2025-09-27");
    assert.equal(result.values[0].value, 359241000000);
    assert.equal(result.values[0].frame, "CY2025Q3I");
    assert.equal("frame" in result.values[1], false);
    const wrongUnit = await c.callTool({
        name: "company_concept",
        arguments: { cik: "320193", concept: "Assets", unit: "EUR" },
    });
    assert.equal(wrongUnit.isError, true);
    assert.match(wrongUnit.content[0].text, /available units: USD, shares/);
    const missing = await c.callTool({
        name: "company_concept",
        arguments: { cik: "320193", concept: "Nope" },
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /No us-gaap concept "Nope"/);
});

test("filing_search passes phrase, forms and dates and maps hits to Archives URLs", async (t) => {
    let seen;
    const stub = secFetch(t);
    stub.mock.mockImplementation(async (input) => {
        seen = new URL(input);
        return Response.json(EFTS);
    });
    const c = await client();
    t.after(() => c.close());
    const result = JSON.parse(
        (
            await c.callTool({
                name: "filing_search",
                arguments: {
                    query: '"supply chain"',
                    forms: "10-K,10-Q",
                    start_date: "2025-01-01",
                    end_date: "2025-12-31",
                },
            })
        ).content[0].text,
    );
    assert.equal(seen.hostname, "efts.sec.gov");
    assert.equal(seen.searchParams.get("q"), '"supply chain"');
    assert.equal(seen.searchParams.get("forms"), "10-K,10-Q");
    assert.equal(seen.searchParams.get("dateRange"), "custom");
    assert.equal(seen.searchParams.get("startdt"), "2025-01-01");
    assert.equal(seen.searchParams.get("enddt"), "2025-12-31");
    assert.equal(result.total_hits, 2);
    assert.deepEqual(result.hits[0], {
        accession_number: "0000950170-25-029134",
        form: "10-K",
        filed: "2025-02-27",
        company: "Yum China Holdings, Inc.  (YUMC)  (CIK 0001673358)",
        cik: "0001673358",
        period_ending: "2024-12-31",
        file_type: "EX-21.1",
        document: "yumc-ex21_1.htm",
        url: "https://www.sec.gov/Archives/edgar/data/1673358/000095017025029134/yumc-ex21_1.htm",
    });
});

test("invalid arguments fail before any SEC request", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("must not fetch");
    });
    const c = await client();
    t.after(() => c.close());
    for (const [name, arguments_] of [
        ["company_filings", {}],
        ["company_filings", { cik: "320193", ticker: "AAPL" }],
        ["company_concept", { ticker: "AAPL" }],
        ["company_search", { query: " " }],
        ["filing_search", { query: "energy", start_date: "2025-01-01" }],
        [
            "filing_search",
            {
                query: "energy",
                start_date: "2025-02-01",
                end_date: "2025-01-01",
            },
        ],
        [
            "filing_search",
            {
                query: "energy",
                start_date: "2025-02-30",
                end_date: "2025-03-01",
            },
        ],
    ]) {
        const result = await c.callTool({ name, arguments: arguments_ });
        assert.equal(
            result.isError,
            true,
            `${name} ${JSON.stringify(arguments_)}`,
        );
    }
    assert.equal(stub.mock.callCount(), 0);
});

test("unknown tickers, missing submissions and rate limits are tool errors", async (t) => {
    let mode = "tickers";
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (mode === "rate-limited")
            return new Response("slow down", { status: 429 });
        if (url.pathname.startsWith("/submissions/"))
            return new Response("no", { status: 404 });
        return Response.json(TICKERS);
    });
    const c = await client();
    t.after(() => c.close());
    const unknown = await c.callTool({
        name: "company_filings",
        arguments: { ticker: "ZZZZ" },
    });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /No SEC company with ticker "ZZZZ"/);
    const missing = await c.callTool({
        name: "company_filings",
        arguments: { cik: "9999999999" },
    });
    assert.equal(missing.isError, true);
    assert.match(
        missing.content[0].text,
        /No SEC submissions for CIK 9999999999/,
    );
    mode = "rate-limited";
    const limited = await c.callTool({
        name: "filing_search",
        arguments: { query: "energy" },
    });
    assert.equal(limited.isError, true);
    assert.match(limited.content[0].text, /rate limited/);
});
