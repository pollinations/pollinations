import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

afterEach(() => mock.restoreAll());

async function client(t, modern = false) {
    const client = new Client(
        { name: "research-test", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://private.test/"), {
            requestInit: {
                headers: {
                    Authorization: "Bearer sk_never_forward",
                    Cookie: "never=forward",
                },
            },
            fetch: (input, init) =>
                worker.fetch(
                    input instanceof Request ? input : new Request(input, init),
                ),
        }),
    );
    t.after(() => client.close());
    return client;
}

const value = (result) => JSON.parse(result.content[0].text);
const call = async (client, name, args) => {
    return client.callTool({ name, arguments: args });
};

test("RFC tools distinguish Datatracker modification time from publication and extract body sections after the contents", async (t) => {
    mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(new Headers(init.headers).get("authorization"), null);
        if (url.hostname === "datatracker.ietf.org")
            return Response.json({
                objects: [
                    {
                        name: "rfc9110",
                        title: "HTTP Semantics",
                        time: "2026-01-01",
                        abstract: "HTTP",
                    },
                ],
            });
        if (url.pathname.endsWith(".json"))
            return Response.json({
                doc_id: "RFC9110",
                pub_date: "June 2022",
                title: "HTTP Semantics",
                authors: ["R. Fielding"],
                obsoletes: ["7231"],
            });
        return new Response(
            "Contents\n3.1.  Core Concepts ........ 3\n\n3.1.  Core Concepts\nActual section text\n3.1.1.  Detail\nSubsection\n3.2.  Next Section\nExcluded",
            { headers: { "content-type": "text/plain" } },
        );
    });
    const c = await client(t);
    let result = await call(c, "rfc_search", { query: "HTTP", limit: 1 });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).rfcs[0].modifiedAt, "2026-01-01");
    assert.equal(value(result).rfcs[0].rfc, 9110);
    result = await call(c, "rfc_metadata", { rfc: 9110 });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).pubDate, "June 2022");
    assert.deepEqual(value(result).obsoletes, ["7231"]);
    result = await call(c, "rfc_section", { rfc: 9110, section: "3.1" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(value(result).content, /Actual section text/);
    assert.match(value(result).content, /Subsection/);
    assert.doesNotMatch(value(result).content, /Excluded|\.\.\.\./);
});

test("Wikidata filters metadata and claims at source and preserves time calendar and labels", async (t) => {
    const actions = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input),
            q = url.searchParams,
            action = q.get("action");
        actions.push(action);
        assert.equal(url.hostname, "www.wikidata.org");
        if (action === "wbsearchentities")
            return Response.json({
                search: [
                    {
                        id: "Q42",
                        label: "Douglas Adams",
                        description: "writer",
                        concepturi: "https://www.wikidata.org/wiki/Q42",
                    },
                ],
            });
        if (action === "wbgetentities") {
            assert.equal(
                q.get("props"),
                "labels|descriptions|aliases|sitelinks/urls",
            );
            assert.equal(q.get("languages"), "de|en");
            return Response.json({
                entities: {
                    Q42: {
                        type: "item",
                        labels: { en: { value: "Douglas Adams" } },
                        sitelinks: {
                            enwiki: {
                                title: "Douglas Adams",
                                url: "https://en.wikipedia.org/wiki/Douglas_Adams",
                            },
                        },
                    },
                },
            });
        }
        assert.equal(action, "wbgetclaims");
        assert.equal(q.get("property"), "P569");
        return Response.json({
            claims: {
                P569: [
                    {
                        rank: "normal",
                        mainsnak: {
                            datatype: "time",
                            datavalue: {
                                value: {
                                    time: "+1952-03-11T00:00:00Z",
                                    precision: 11,
                                    calendarmodel:
                                        "http://www.wikidata.org/entity/Q1985727",
                                },
                            },
                        },
                    },
                ],
            },
        });
    });
    const c = await client(t);
    let result = await call(c, "search_entities", { query: "Douglas Adams" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).results[0].id, "Q42");
    result = await call(c, "get_entity", {
        id: "Q42",
        language: "de",
        properties: ["P569"],
        resolve_labels: false,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).label, "Douglas Adams");
    assert.equal(
        value(result).wikipedia.url,
        "https://en.wikipedia.org/wiki/Douglas_Adams",
    );
    assert.equal(value(result).returned_properties, 1);
    assert.equal(
        value(result).claims.P569[0].value.calendar,
        "http://www.wikidata.org/entity/Q1985727",
    );
    assert.equal(actions.length, 3);
});

test("Wikidata reads claims from the canonical entity after a merge", async (t) => {
    const seen = [];
    mock.method(globalThis, "fetch", async (input) => {
        const q = new URL(input).searchParams;
        const action = q.get("action");
        if (action === "wbgetentities") {
            seen.push([action, q.get("ids")]);
            return Response.json({
                entities: {
                    Q123: {
                        id: "Q456",
                        type: "item",
                        labels: { en: { value: "Canonical item" } },
                    },
                },
            });
        }

        assert.equal(action, "wbgetclaims");
        seen.push([action, q.get("entity")]);
        assert.equal(q.get("property"), "P31");
        if (q.get("entity") === "Q123") {
            return Response.json({
                error: {
                    code: "unresolved-redirect",
                    info: "The given entity ID refers to a redirect, which is not supported in this context.",
                },
            });
        }
        return Response.json({
            claims: {
                P31: [
                    {
                        rank: "normal",
                        mainsnak: { datavalue: { value: { id: "Q5" } } },
                    },
                ],
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "get_entity", {
        id: "Q123",
        properties: ["P31"],
        resolve_labels: false,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const entity = value(result);
    assert.equal(entity.id, "Q456");
    assert.equal(entity.url, "https://www.wikidata.org/wiki/Q456");
    assert.equal(entity.label, "Canonical item");
    assert.equal(entity.claims.P31[0].value.id, "Q5");
    assert.deepEqual(seen, [
        ["wbgetentities", "Q123"],
        ["wbgetclaims", "Q456"],
    ]);
});

test("Wikidata links to property and lexeme namespaces", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        const params = new URL(input).searchParams;
        const action = params.get("action");
        if (action === "wbsearchentities")
            return Response.json({ search: [{ id: params.get("search") }] });
        if (action === "wbgetentities") {
            const id = params.get("ids");
            return Response.json({ entities: { [id]: { id } } });
        }
        assert.equal(action, "wbgetclaims");
        return Response.json({ claims: {} });
    });
    const c = await client(t);
    for (const [id, title] of [
        ["P31", "Property:P31"],
        ["L1", "Lexeme:L1"],
    ]) {
        const expected = `https://www.wikidata.org/wiki/${title}`;
        let result = await call(c, "search_entities", { query: id });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.equal(value(result).results[0].url, expected);
        result = await call(c, "get_entity", { id, resolve_labels: false });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.equal(value(result).url, expected);
    }
});

test("search_entities reports an error Wikidata sends with HTTP 200", async (t) => {
    const info = 'Unrecognized value for parameter "language": jp.';
    mock.method(globalThis, "fetch", async () =>
        Response.json({ error: { code: "badvalue", info } }),
    );
    const c = await client(t);
    const result = await call(c, "search_entities", {
        query: "cat",
        language: "jp",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Unrecognized value.*jp/);
});

test("Wikidata counts only valued statements toward the per-property cap", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const action = url.searchParams.get("action");
        if (action === "wbgetentities") {
            return Response.json({
                entities: {
                    Q1: {
                        type: "item",
                        labels: { en: { value: "Universe" } },
                        sitelinks: {},
                    },
                },
            });
        }
        assert.equal(action, "wbgetclaims");
        assert.equal(url.searchParams.get("property"), "P31");
        return Response.json({
            claims: {
                P31: [
                    {
                        rank: "normal",
                        mainsnak: { snaktype: "novalue" },
                    },
                    {
                        rank: "normal",
                        mainsnak: {
                            datatype: "wikibase-item",
                            datavalue: { value: { id: "Q5" } },
                        },
                    },
                    {
                        rank: "normal",
                        mainsnak: {
                            datatype: "wikibase-item",
                            datavalue: { value: { id: "Q6" } },
                        },
                    },
                ],
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "get_entity", {
        id: "Q1",
        properties: ["P31"],
        max_claims_per_property: 1,
        resolve_labels: false,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result).claims, {
        P31: [{ value: { id: "Q5" }, rank: "normal" }],
    });
    assert.equal(value(result).returned_properties, 1);
});

test("Wikidata keeps the preferred statement and dates when it caps claims", async (t) => {
    const population = (amount, rank, time) => ({
        rank,
        mainsnak: {
            datatype: "quantity",
            datavalue: { value: { amount, unit: "1" } },
        },
        qualifiers: {
            P585: [
                {
                    datatype: "time",
                    datavalue: {
                        value: {
                            time,
                            precision: 9,
                            calendarmodel:
                                "http://www.wikidata.org/entity/Q1985727",
                        },
                    },
                },
            ],
        },
    });
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (url.searchParams.get("action") === "wbgetentities")
            return Response.json({ entities: { Q30: { type: "item" } } });
        return Response.json({
            claims: {
                P1082: [
                    population("+1", "deprecated", "+1780-00-00T00:00:00Z"),
                    population("+3929214", "normal", "+1790-00-00T00:00:00Z"),
                    population("+5308483", "normal", "+1800-00-00T00:00:00Z"),
                    population("+340", "preferred", "+2024-00-00T00:00:00Z"),
                ],
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "get_entity", {
        id: "Q30",
        properties: ["P1082"],
        max_claims_per_property: 2,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result).claims.P1082, [
        {
            value: { amount: "+340", unit: null },
            rank: "preferred",
            point_in_time: {
                time: "+2024-00-00T00:00:00Z",
                precision: 9,
                calendar: "http://www.wikidata.org/entity/Q1985727",
            },
        },
        {
            value: { amount: "+3929214", unit: null },
            rank: "normal",
            point_in_time: {
                time: "+1790-00-00T00:00:00Z",
                precision: 9,
                calendar: "http://www.wikidata.org/entity/Q1985727",
            },
        },
    ]);
});

test("Wikidata uses the base language for labels and sitelinks on variants", async (t) => {
    let sitefilter;
    let languages;
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const action = url.searchParams.get("action");
        if (action === "wbgetentities") {
            sitefilter = url.searchParams.get("sitefilter");
            languages = url.searchParams.get("languages");
            return Response.json({
                entities: {
                    Q1: {
                        type: "item",
                        labels: {
                            zh: { value: "\u5b87\u5b99" },
                            en: { value: "Universe" },
                        },
                        aliases: {
                            "zh-hans": [],
                            zh: [{ value: "\u5927\u5b87\u5b99" }],
                        },
                        sitelinks: {
                            zhwiki: {
                                title: "宇宙",
                                url: "https://zh.wikipedia.org/wiki/宇宙",
                            },
                        },
                    },
                },
            });
        }
        return Response.json({ claims: {} });
    });
    const c = await client(t);
    const result = await call(c, "get_entity", {
        id: "Q1",
        language: "zh-hans",
        resolve_labels: false,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(sitefilter, "zh-hanswiki|zhwiki|enwiki");
    assert.equal(languages, "zh-hans|zh|en");
    assert.equal(value(result).label, "\u5b87\u5b99");
    assert.deepEqual(value(result).aliases, ["\u5927\u5b87\u5b99"]);
    assert.equal(
        value(result).wikipedia.url,
        "https://zh.wikipedia.org/wiki/宇宙",
    );
});

test("Wikidata accepts numeric region variants such as es-419", async (t) => {
    let sitefilter;
    let languages;
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const action = url.searchParams.get("action");
        if (action === "wbgetentities") {
            sitefilter = url.searchParams.get("sitefilter");
            languages = url.searchParams.get("languages");
            return Response.json({
                entities: {
                    Q1: {
                        type: "item",
                        labels: {
                            "es-419": { value: "Universo (Latinoamérica)" },
                            es: { value: "Universo" },
                        },
                        sitelinks: {
                            eswiki: {
                                title: "Universo",
                                url: "https://es.wikipedia.org/wiki/Universo",
                            },
                        },
                    },
                },
            });
        }
        return Response.json({ claims: {} });
    });
    const c = await client(t);
    const result = await call(c, "get_entity", {
        id: "Q1",
        language: "es-419",
        resolve_labels: false,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(sitefilter, "es-419wiki|eswiki|enwiki");
    assert.equal(languages, "es-419|es|en");
    assert.equal(value(result).label, "Universo (Latinoamérica)");
    assert.equal(
        value(result).wikipedia.url,
        "https://es.wikipedia.org/wiki/Universo",
    );
});

test("Europe PMC keeps core journal titles, PMID source, abstract text and search filters", async (t) => {
    const queries = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        queries.push(url.searchParams.get("query"));
        assert.equal(url.hostname, "www.ebi.ac.uk");
        return Response.json({
            hitCount: 1,
            resultList: {
                result: [
                    {
                        id: "32554568",
                        source: "MED",
                        title: "Trial",
                        journalInfo: { journal: { title: "Clinical Journal" } },
                        abstractText: "<p>One &amp; two.</p><p>Next.</p>",
                        pubTypeList: { pubType: ["Clinical Trial"] },
                    },
                ],
            },
        });
    });
    const c = await client(t);
    let result = await call(c, "search_articles", {
        query: "trial",
        open_access: true,
        min_year: 2020,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(queries[0], /OPEN_ACCESS:y/);
    assert.match(queries[0], /PUB_YEAR:\[2020 TO/);
    result = await call(c, "get_article", { id: "32554568" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(queries[1], "EXT_ID:32554568 AND SRC:MED");
    assert.equal(value(result).journal, "Clinical Journal");
    assert.equal(value(result).abstract, "One & two.\n\nNext.");
});

test("arXiv parses Atom entries, maps sort names and rejects malformed IDs before any request", async (t) => {
    const requests = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        requests.push(url.searchParams);
        assert.equal(url.hostname, "export.arxiv.org");
        return new Response(`<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>19447</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/hep-th/9901001v3</id>
    <title>String Junctions &amp;
      Duals</title>
    <updated>2023-08-02T00:41:18Z</updated>
    <summary> We study $T^2$ &lt;compactifications&gt;. </summary>
    <category term="hep-th" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
    <published>1999-01-01T00:00:00Z</published>
    <arxiv:journal_ref>Prog.Theor.Phys.101:1155-1164,1999</arxiv:journal_ref>
    <arxiv:doi>10.1143/PTP.101.1155</arxiv:doi>
    <arxiv:primary_category term="hep-th"/>
    <author><name>Yosuke Imamura</name></author>
    <author><name>Ana &amp; Bo</name></author>
  </entry>
</feed>`);
    });
    const c = await client(t);
    let result = await call(c, "arxiv_search", {
        query: "ti:junction AND cat:hep-th",
        limit: 5,
        sort: "submitted",
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(requests[0].get("search_query"), "ti:junction AND cat:hep-th");
    assert.equal(requests[0].get("sortBy"), "submittedDate");
    assert.equal(requests[0].get("max_results"), "5");
    assert.equal(value(result).total, 19447);
    const [paper] = value(result).papers;
    assert.equal(paper.id, "hep-th/9901001");
    assert.equal(paper.version, 3);
    assert.equal(paper.title, "String Junctions & Duals");
    assert.deepEqual(paper.authors, ["Yosuke Imamura", "Ana & Bo"]);
    assert.deepEqual(paper.categories, ["hep-th", "cs.LG"]);
    assert.equal(paper.primary_category, "hep-th");
    assert.equal(paper.abstract, "We study $T^2$ <compactifications>.");
    assert.equal(paper.doi, "10.1143/PTP.101.1155");
    assert.equal(paper.comment, null);
    assert.equal(paper.pdf_url, "https://arxiv.org/pdf/hep-th/9901001");

    result = await call(c, "arxiv_paper", { id: "arXiv:hep-th/9901001" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(requests[1].get("id_list"), "hep-th/9901001");
    assert.equal(
        value(result).journal_ref,
        "Prog.Theor.Phys.101:1155-1164,1999",
    );

    result = await call(c, "arxiv_paper", { id: "notanid" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Use an arXiv ID/);
    assert.equal(requests.length, 2);
});

test("arXiv error entries pass on arXiv's message", async (t) => {
    mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(`<feed><entry>
    <id>https://arxiv.org/api/errors#incorrect_id_format_for_x</id>
    <title>Error</title>
    <summary>incorrect id format for x</summary>
  </entry></feed>`),
    );
    const c = await client(t);
    const result = await call(c, "arxiv_search", { query: "ti:" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /arXiv: incorrect id format for x/);
});

test("World Bank uses arbitrary official codes, source metadata, descending years, missing-value filtering and country lookup", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.hostname, "api.worldbank.org");
        if (url.pathname.includes("/indicator/")) {
            assert.match(url.pathname, /SP.POP.TOTL$/);
            return Response.json([
                {},
                [
                    ...[
                        ["2020", 1],
                        ["2022", null],
                        ["2021", 2],
                    ].map(([date, value]) => ({
                        date,
                        value,
                        countryiso3code: "JPN",
                        country: { value: "Japan" },
                        indicator: { value: "Population, total" },
                        unit: "people",
                    })),
                ],
            ]);
        }
        return Response.json([
            {},
            [
                {
                    id: "JPN",
                    iso2Code: "JP",
                    name: "Japan",
                    region: { value: "East Asia & Pacific" },
                    capitalCity: "Tokyo",
                    latitude: "35",
                    longitude: "139",
                },
            ],
        ]);
    });
    const c = await client(t);
    let result = await call(c, "get_indicator_data", {
        indicator: "SP.POP.TOTL",
        countries: ["JPN"],
        start_year: 2020,
        end_year: 2022,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).indicator.name, "Population, total");
    assert.equal(value(result).indicator.unit, "people");
    assert.deepEqual(value(result).countries[0].observations, [
        { year: "2021", value: 2 },
        { year: "2020", value: 1 },
    ]);
    result = await call(c, "list_countries", { query: "japan" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).countries[0].iso3, "JPN");
});

for (const modern of [false, true]) {
    test(`stateless ${modern ? "modern" : "legacy"} discovery`, async (t) => {
        const c = await client(t, modern);
        assert.deepEqual(
            (await c.listTools()).tools.map((t) => t.name).sort(),
            [
                "wikipedia_page",
                "wikipedia_search",
                "wiktionary_define",
                "rfc_search",
                "rfc_metadata",
                "rfc_section",
                "search_entities",
                "get_entity",
                "search_articles",
                "get_article",
                "arxiv_search",
                "arxiv_paper",
                "get_indicator_data",
                "list_countries",
                "crossref_search",
                "crossref_work",
                "cve_record",
            ].sort(),
        );
    });
}

test("non-root routes stay private", async () => {
    assert.equal(
        (await worker.fetch(new Request("https://private.test/no"))).status,
        404,
    );
});

test("search uses fixed Wikipedia edition, bounded query and no credentials", async (t) => {
    mock.method(globalThis, "fetch", async (url, options) => {
        // Let workerd validate RequestInit even when the upstream is a fixture.
        const request = new Request(url, options);
        const target = new URL(request.url);
        assert.equal(target.hostname, "de.wikipedia.org");
        assert.equal(target.searchParams.get("q"), "A & B");
        assert.equal(target.searchParams.get("limit"), "3");
        assert.equal(request.redirect, "follow");
        const headers = request.headers;
        assert.equal(headers.get("authorization"), null);
        assert.equal(headers.get("cookie"), null);
        assert.match(headers.get("user-agent"), /hello@pollinations.ai/);
        return Response.json({
            pages: [
                {
                    title: "A",
                    key: "A",
                    excerpt: "<b>A</b>",
                    description: "test",
                },
            ],
        });
    });
    const c = await client(t);
    const result = await call(c, "wikipedia_search", {
        query: "A & B",
        language: "de",
        limit: 3,
    });
    assert.deepEqual(value(result), [
        {
            title: "A",
            description: "test",
            excerpt: "<b>A</b>",
            url: "https://de.wikipedia.org/wiki/A",
        },
    ]);
});

test("summary and full article preserve source citation and report truncation", async (t) => {
    mock.method(globalThis, "fetch", async (url) => {
        const target = new URL(url);
        if (target.pathname.includes("/summary/"))
            return Response.json({
                title: "A",
                description: "short",
                extract: "Summary",
                content_urls: {
                    desktop: { page: "https://en.wikipedia.org/wiki/A" },
                },
            });
        assert.equal(target.searchParams.get("titles"), "A & B");
        assert.equal(target.searchParams.get("explaintext"), "1");
        return Response.json({
            query: { pages: [{ title: "A", extract: "x".repeat(21000) }] },
        });
    });
    const c = await client(t);
    assert.equal(
        value(await call(c, "wikipedia_page", { title: "A" })).text,
        "Summary",
    );
    const result = value(
        await call(c, "wikipedia_page", { title: "A & B", full: true }),
    );
    assert.equal(result.text.length, 20000);
    assert.equal(result.truncated, true);
    assert.equal(result.url, "https://en.wikipedia.org/wiki/A");
});

test("dictionary matches name or language code and preserves definitions/examples", async (t) => {
    const entries = [
        {
            partOfSpeech: "Noun",
            language: "English",
            definitions: [
                {
                    definition: "<a>Word</a>",
                    examples: [{ example: "A word." }],
                },
            ],
        },
    ];
    mock.method(globalThis, "fetch", async (url) => {
        assert.equal(new URL(url).hostname, "en.wiktionary.org");
        return Response.json({
            en: entries,
            fr: [{ language: "French", definitions: [] }],
        });
    });
    const c = await client(t);
    for (const language of ["en", "English"]) {
        assert.deepEqual(
            value(
                await call(c, "wiktionary_define", { word: "word", language }),
            ).entries,
            entries,
        );
    }
    const missing = await call(c, "wiktionary_define", {
        word: "word",
        language: "Finnish",
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /No Finnish definitions/);
});

test("rejects malformed language, limits and empty inputs before fetch", async (t) => {
    let count = 0;
    mock.method(globalThis, "fetch", async () => {
        count++;
        throw new Error("unexpected");
    });
    const c = await client(t);
    for (const args of [
        { query: "x", language: "en.evil.test" },
        { query: "x", language: "en/../x" },
        { query: "x", limit: 50 },
        { query: " " },
    ]) {
        const result = await call(c, "wikipedia_search", args).catch(() => ({
            isError: true,
        }));
        assert.equal(result.isError, true);
    }
    assert.equal(count, 0);
});

for (const status of [404, 429, 503]) {
    test(`upstream ${status} becomes a tool error without leaking its body`, async (t) => {
        mock.method(
            globalThis,
            "fetch",
            async () =>
                new Response("private source stack", {
                    status,
                    headers: { "Retry-After": "10" },
                }),
        );
        const result = await call(await client(t), "wikipedia_page", {
            title: "missing",
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, new RegExp(String(status)));
        assert.doesNotMatch(result.content[0].text, /private source stack/);
    });
}

test("missing full page and action API errors are not successful empty responses", async (t) => {
    const c = await client(t);
    for (const [body, message] of [
        [{ query: { pages: [{ missing: true }] } }, /page not found/],
        [{ error: { info: "Please wait." } }, /Please wait/],
    ]) {
        mock.method(globalThis, "fetch", async () => Response.json(body));
        const result = await call(c, "wikipedia_page", {
            title: "missing",
            full: true,
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, message);
    }
});

test("streamed oversized source is bounded, aborted and reported", async (t) => {
    let signal;
    mock.method(globalThis, "fetch", async (_, options) => {
        signal = options.signal;
        return new Response(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(513 * 1024));
                    controller.close();
                },
            }),
        );
    });
    const result = await call(await client(t), "wikipedia_search", {
        query: "large",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /512 KiB/);
    assert.equal(signal.aborted, true);
});

test("declared oversized body is rejected before reading", async (t) => {
    mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response("{}", {
                headers: { "content-length": String(600 * 1024) },
            }),
    );
    const result = await call(await client(t), "wikipedia_search", {
        query: "large",
    });
    assert.equal(result.isError, true);
});

test("CrossRef search and work lookup formats DOIs, authors and citation metrics", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.hostname, "api.crossref.org");
        assert.equal(url.searchParams.get("mailto"), "hello@pollinations.ai");
        if (url.pathname === "/works") {
            return Response.json({
                status: "ok",
                message: {
                    "total-results": 1,
                    items: [
                        {
                            DOI: "10.1038/nature12373",
                            title: [
                                "CRISPR-Cas9 System for Genome Engineering",
                            ],
                            author: [{ given: "Jennifer", family: "Doudna" }],
                            "container-title": ["Nature"],
                            published: { "date-parts": [[2020, 10, 21]] },
                            type: "journal-article",
                            "is-referenced-by-count": 4820,
                            abstract:
                                "<jats:p>A programmable RNA-guided genome editing platform.</jats:p>",
                        },
                    ],
                },
            });
        }
        if (url.pathname.includes("10.1038")) {
            return Response.json({
                status: "ok",
                message: {
                    DOI: "10.1038/nature12373",
                    title: ["CRISPR-Cas9 System for Genome Engineering"],
                    author: [{ given: "Jennifer", family: "Doudna" }],
                    "container-title": ["Nature"],
                    published: { "date-parts": [[2020, 10, 21]] },
                    type: "journal-article",
                    "is-referenced-by-count": 4820,
                    abstract:
                        "A programmable RNA-guided genome editing platform.",
                },
            });
        }
        return new Response("Not found", { status: 404 });
    });

    const c = await client(t);
    const searchRes = await call(c, "crossref_search", {
        query: "CRISPR",
        limit: 1,
    });
    assert.notEqual(searchRes.isError, true, JSON.stringify(searchRes));
    const searchVal = value(searchRes);
    assert.equal(searchVal.totalResults, 1);
    assert.equal(searchVal.works[0].doi, "10.1038/nature12373");
    assert.deepEqual(searchVal.works[0].authors, ["Jennifer Doudna"]);
    assert.equal(searchVal.works[0].citations, 4820);
    assert.match(searchVal.works[0].abstract, /programmable RNA-guided/);

    const workRes = await call(c, "crossref_work", {
        doi: "10.1038/nature12373",
    });
    assert.notEqual(workRes.isError, true, JSON.stringify(workRes));
    const workVal = value(workRes);
    assert.equal(workVal.work.doi, "10.1038/nature12373");
    assert.equal(workVal.work.container, "Nature");
});

test("cve_record returns the canonical CNA record, caps references and drops n/a placeholders", async (t) => {
    const requests = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        assert.match(
            request.headers.get("user-agent"),
            /hello@pollinations.ai/,
        );
        const url = new URL(request.url);
        assert.equal(url.hostname, "cveawg.mitre.org");
        if (url.pathname === "/api/cve/CVE-2021-44228")
            return Response.json({
                dataType: "CVE_RECORD",
                dataVersion: "5.1",
                cveMetadata: {
                    state: "PUBLISHED",
                    cveId: "CVE-2021-44228",
                    assignerOrgId: "f0158376-9dc2-43b6-827c-5f631a4d8d09",
                    assignerShortName: "apache",
                    dateUpdated: "2025-10-21T23:25:23.121Z",
                    dateReserved: "2021-11-26T00:00:00.000Z",
                    datePublished: "2021-12-10T00:00:00.000Z",
                },
                containers: {
                    cna: {
                        title: "Apache Log4j2 JNDI features do not protect against attacker controlled LDAP and other JNDI related endpoints",
                        descriptions: [
                            {
                                lang: "en",
                                value: "Apache Log4j2 2.0-beta9 through 2.15.0 (excluding security releases 2.12.2, 2.12.3, and 2.3.1) JNDI features used in configuration, log messages, and parameters do not protect against attacker controlled LDAP and other JNDI related endpoints. An attacker who can control log messages or log message parameters can execute arbitrary code loaded from LDAP servers when message lookup substitution is enabled. From log4j 2.15.0, this behavior has been disabled by default. From version 2.16.0 (along with 2.12.2, 2.12.3, and 2.3.1), this functionality has been completely removed. Note that this vulnerability is specific to log4j-core and does not affect log4net, log4cxx, or other Apache Logging Services projects.",
                            },
                        ],
                        affected: [
                            {
                                vendor: "Apache Software Foundation",
                                product: "Apache Log4j2",
                                versions: [
                                    {
                                        version: "2.0-beta9",
                                        status: "affected",
                                        lessThan: "log4j-core*",
                                        versionType: "custom",
                                        changes: [
                                            {
                                                at: "2.3.1",
                                                status: "unaffected",
                                            },
                                            {
                                                at: "2.15.0",
                                                status: "unaffected",
                                            },
                                        ],
                                    },
                                ],
                            },
                        ],
                        references: [
                            {
                                url: "https://logging.apache.org/log4j/2.x/security.html",
                            },
                            {
                                name: "[oss-security] 20211210 CVE-2021-44228: Apache Log4j2 JNDI features do not protect against attacker controlled LDAP and other JNDI related endpoints",
                                tags: ["mailing-list"],
                                url: "http://www.openwall.com/lists/oss-security/2021/12/10/1",
                            },
                            {
                                name: "DSA-5020",
                                tags: ["vendor-advisory"],
                                url: "https://www.debian.org/security/2021/dsa-5020",
                            },
                        ],
                        problemTypes: [
                            {
                                descriptions: [
                                    {
                                        type: "CWE",
                                        lang: "en",
                                        description:
                                            "CWE-502 Deserialization of Untrusted Data",
                                        cweId: "CWE-502",
                                    },
                                ],
                            },
                            {
                                descriptions: [
                                    {
                                        type: "CWE",
                                        lang: "en",
                                        description:
                                            "CWE-400 Uncontrolled Resource Consumption",
                                        cweId: "CWE-400",
                                    },
                                ],
                            },
                        ],
                        metrics: [
                            {
                                other: {
                                    type: "unknown",
                                    content: { other: "critical" },
                                },
                            },
                        ],
                    },
                },
            });
        if (url.pathname === "/api/cve/CVE-2014-0160")
            return Response.json({
                dataType: "CVE_RECORD",
                dataVersion: "5.1",
                cveMetadata: {
                    state: "PUBLISHED",
                    cveId: "CVE-2014-0160",
                    assignerOrgId: "53f830b8-0a3f-465b-8143-3b8a9948e749",
                    assignerShortName: "redhat",
                    dateUpdated: "2025-10-22T00:05:38.217Z",
                    dateReserved: "2013-12-03T00:00:00.000Z",
                    datePublished: "2014-04-07T00:00:00.000Z",
                },
                containers: {
                    cna: {
                        descriptions: [
                            {
                                lang: "en",
                                value: "The (1) TLS and (2) DTLS implementations in OpenSSL 1.0.1 before 1.0.1g do not properly handle Heartbeat Extension packets, which allows remote attackers to obtain sensitive information from process memory via crafted packets that trigger a buffer over-read, as demonstrated by reading private keys, related to d1_both.c and t1_lib.c, aka the Heartbleed bug.",
                            },
                        ],
                        affected: [
                            {
                                vendor: "n/a",
                                product: "n/a",
                                versions: [
                                    { version: "n/a", status: "affected" },
                                ],
                            },
                        ],
                        references: [
                            {
                                url: "https://support.f5.com/kb/en-us/solutions/public/15000/100/sol15159.html?sr=36517217",
                            },
                            {
                                name: "1030077",
                                tags: ["vdb-entry"],
                                url: "http://www.securitytracker.com/id/1030077",
                            },
                            ...Array.from({ length: 19 }, (_, i) => ({
                                url: `https://example.com/ref${i}`,
                            })),
                        ],
                        problemTypes: [
                            {
                                descriptions: [
                                    {
                                        type: "text",
                                        lang: "en",
                                        description: "n/a",
                                    },
                                ],
                            },
                        ],
                    },
                },
            });
        if (url.pathname === "/api/cve/CVE-2020-0001")
            return Response.json({
                cveMetadata: { state: "PUBLISHED", cveId: "CVE-2020-0001" },
                containers: {
                    cna: {
                        descriptions: [{ lang: "en", value: "Many products." }],
                        affected: Array.from({ length: 12 }, (_, i) => ({
                            vendor: `Vendor ${i}`,
                            product: `Product ${i}`,
                            versions: Array.from({ length: 12 }, (_, j) => ({
                                version: `1.${j}`,
                                status: "affected",
                                changes: Array.from(
                                    { length: 12 },
                                    (_, k) => ({
                                        at: `2.${k}`,
                                        status: "unaffected",
                                    }),
                                ),
                            })),
                        })),
                        references: [],
                    },
                },
            });
        return new Response("private source stack", { status: 404 });
    });
    const c = await client(t);
    let result = await call(c, "cve_record", { cve: "cve-2021-44228" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(new URL(requests[0].url).pathname, "/api/cve/CVE-2021-44228");
    assert.deepEqual(value(result), {
        cve: "CVE-2021-44228",
        state: "PUBLISHED",
        title: "Apache Log4j2 JNDI features do not protect against attacker controlled LDAP and other JNDI related endpoints",
        description:
            "Apache Log4j2 2.0-beta9 through 2.15.0 (excluding security releases 2.12.2, 2.12.3, and 2.3.1) JNDI features used in configuration, log messages, and parameters do not protect against attacker controlled LDAP and other JNDI related endpoints. An attacker who can control log messages or log message parameters can execute arbitrary code loaded from LDAP servers when message lookup substitution is enabled. From log4j 2.15.0, this behavior has been disabled by default. From version 2.16.0 (along with 2.12.2, 2.12.3, and 2.3.1), this functionality has been completely removed. Note that this vulnerability is specific to log4j-core and does not affect log4net, log4cxx, or other Apache Logging Services projects.",
        descriptionTruncated: false,
        assigner: "apache",
        datePublished: "2021-12-10T00:00:00.000Z",
        dateReserved: "2021-11-26T00:00:00.000Z",
        dateUpdated: "2025-10-21T23:25:23.121Z",
        cvss: null,
        cwes: [
            {
                id: "CWE-502",
                description: "CWE-502 Deserialization of Untrusted Data",
            },
            {
                id: "CWE-400",
                description: "CWE-400 Uncontrolled Resource Consumption",
            },
        ],
        affected: [
            {
                vendor: "Apache Software Foundation",
                product: "Apache Log4j2",
                defaultStatus: null,
                versionsTotal: 1,
                versionsTruncated: false,
                versions: [
                    {
                        version: "2.0-beta9",
                        status: "affected",
                        lessThan: "log4j-core*",
                        lessThanOrEqual: null,
                        versionType: "custom",
                        changesTotal: 2,
                        changesTruncated: false,
                        changes: [
                            { at: "2.3.1", status: "unaffected" },
                            { at: "2.15.0", status: "unaffected" },
                        ],
                    },
                ],
            },
        ],
        affectedTotal: 1,
        affectedTruncated: false,
        referencesTotal: 3,
        referencesTruncated: false,
        references: [
            {
                url: "https://logging.apache.org/log4j/2.x/security.html",
                name: null,
                tags: [],
            },
            {
                url: "http://www.openwall.com/lists/oss-security/2021/12/10/1",
                name: "[oss-security] 20211210 CVE-2021-44228: Apache Log4j2 JNDI features do not protect against attacker controlled LDAP and other JNDI related endpoints",
                tags: ["mailing-list"],
            },
            {
                url: "https://www.debian.org/security/2021/dsa-5020",
                name: "DSA-5020",
                tags: ["vendor-advisory"],
            },
        ],
        url: "https://www.cve.org/CVERecord?id=CVE-2021-44228",
    });

    result = await call(c, "cve_record", { cve: "CVE-2014-0160" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const heartbleed = value(result);
    assert.equal(heartbleed.title, null);
    assert.match(heartbleed.description, /Heartbleed bug/);
    assert.deepEqual(heartbleed.affected, []);
    assert.equal(heartbleed.affectedTotal, 0);
    assert.equal(heartbleed.affectedTruncated, false);
    assert.equal(heartbleed.referencesTotal, 21);
    assert.equal(heartbleed.referencesTruncated, true);
    assert.deepEqual(heartbleed.cwes, []);
    assert.equal(heartbleed.cvss, null);
    assert.equal(heartbleed.references.length, 20);
    assert.equal(
        heartbleed.references[0].url,
        "https://support.f5.com/kb/en-us/solutions/public/15000/100/sol15159.html?sr=36517217",
    );

    result = await call(c, "cve_record", { cve: "CVE-2020-0001" });
    const many = value(result);
    assert.equal(many.affected.length, 10);
    assert.equal(many.affectedTotal, 12);
    assert.equal(many.affectedTruncated, true);
    assert.equal(many.affected[0].versions.length, 10);
    assert.equal(many.affected[0].versionsTotal, 12);
    assert.equal(many.affected[0].versionsTruncated, true);
    assert.equal(many.affected[0].versions[0].changes.length, 10);
    assert.equal(many.affected[0].versions[0].changesTotal, 12);
    assert.equal(many.affected[0].versions[0].changesTruncated, true);
    assert.deepEqual(many.affected[0].versions[0].changes[0], {
        at: "2.0",
        status: "unaffected",
    });

    result = await call(c, "cve_record", { cve: "CVE-2021-99999" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /CVE record CVE-2021-99999 not found/);
    assert.doesNotMatch(result.content[0].text, /private source stack/);

    for (const bad of ["hello", "CVE-2021-442", "CVE-21-44228", ""]) {
        result = await call(c, "cve_record", { cve: bad }).catch(() => ({
            isError: true,
        }));
        assert.equal(result.isError, true, bad);
    }
    assert.equal(requests.length, 4);
});
