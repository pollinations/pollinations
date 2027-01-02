import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { abstractToText } from "./tools/europe-pmc.js";
import { extractSection } from "./tools/rfc.js";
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

test("lookup_isbn verifies the check digit before the catalogue and returns the entry", async (t) => {
    const seen = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        seen.push(url);
        assert.equal(url.hostname, "openlibrary.org");
        assert.equal(url.searchParams.get("bibkeys"), "ISBN:9780140328721");
        assert.equal(url.searchParams.get("jscmd"), "data");
        return Response.json({
            "ISBN:9780140328721": {
                title: "Fantastic Mr. Fox",
                subtitle: null,
                authors: [{ name: "Roald Dahl" }],
                publishers: [{ name: "Puffin" }],
                publish_places: [{ name: "London" }],
                publish_date: "October 1, 1988",
                number_of_pages: 96,
                subjects: Array.from({ length: 20 }, (_, i) => ({
                    name: `Subject ${i}`,
                })),
                cover: {
                    small: "https://covers.openlibrary.org/b/id/1-S.jpg",
                    large: null,
                },
                url: "http://openlibrary.org/books/OL1M/Fantastic_Mr_Fox",
                identifiers: { isbn_10: ["0140328726"] },
            },
        });
    });
    const res = await call(await client(t), "lookup_isbn", {
        isbn: "978-0-14-032872-1",
    });
    assert.notEqual(res.isError, true);
    const book = value(res);
    assert.equal(book.isbn, "9780140328721");
    assert.equal(book.title, "Fantastic Mr. Fox");
    assert.deepEqual(book.authors, ["Roald Dahl"]);
    assert.equal(book.numberOfPages, 96);
    // The subject list is capped, so a well-indexed book cannot flood the response.
    assert.equal(book.subjects.length, 12);
    // The catalogue answers with http:// links; the result must not.
    assert.equal(
        book.openLibraryUrl,
        "https://openlibrary.org/books/OL1M/Fantastic_Mr_Fox",
    );
    assert.deepEqual(book.identifiers.isbn_10, ["0140328726"]);
    // One request per lookup, and no caller headers reach the public catalogue.
    assert.equal(seen.length, 1);
});

test("lookup_isbn rejects a mistyped digit before making a request", async (t) => {
    let requests = 0;
    mock.method(globalThis, "fetch", async () => {
        requests += 1;
        return Response.json({});
    });
    const c = await client(t);
    for (const isbn of ["9780140328722", "043942088X", "12345"])
        assert.equal(
            (await call(c, "lookup_isbn", { isbn })).isError,
            true,
            isbn,
        );
    assert.equal(requests, 0);
});

test("lookup_isbn reports an ISBN the catalogue does not hold", async (t) => {
    mock.method(globalThis, "fetch", async () => Response.json({}));
    const res = await call(await client(t), "lookup_isbn", {
        isbn: "080442957X",
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /no record/);
});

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
                        std_level: "/api/v1/name/stdlevelname/std/",
                        stream: "/api/v1/name/streamname/ietf/",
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
            "Contents\n3.1.  Core Concepts ........ 3\n\n3.1.  Core Concepts\nActual section text\n3.1.1.  Detail\nSubsection\n3.2.  Next Section\nExcluded\nAppendix A.  Grammar\nAppendix text\nA.1.  Rules\nRule text\nAppendix B  Changes\nLater",
            { headers: { "content-type": "text/plain" } },
        );
    });
    const c = await client(t);
    let result = await call(c, "rfc_search", { query: "HTTP", limit: 1 });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).rfcs[0].modifiedAt, "2026-01-01");
    assert.equal(value(result).rfcs[0].rfc, 9110);
    assert.equal(value(result).rfcs[0].stdLevel, "Internet Standard");
    assert.equal(value(result).rfcs[0].stream, "ietf");
    result = await call(c, "rfc_metadata", { rfc: 9110 });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).pubDate, "June 2022");
    assert.deepEqual(value(result).obsoletes, ["7231"]);
    result = await call(c, "rfc_section", { rfc: 9110, section: "3.1" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(value(result).content, /Actual section text/);
    assert.match(value(result).content, /Subsection/);
    assert.doesNotMatch(value(result).content, /Excluded|\.\.\.\./);
    result = await call(c, "rfc_section", { rfc: 9110, section: "A" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(value(result).content, /^Appendix A\. {2}Grammar\n/);
    assert.match(value(result).content, /Rule text/);
    assert.doesNotMatch(value(result).content, /Later/);
    result = await call(c, "rfc_section", { rfc: 9110, section: "A.1" });
    assert.match(value(result).content, /^A\.1\. {2}Rules\nRule text$/);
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
                        concepturi: "http://www.wikidata.org/entity/Q42",
                    },
                ],
            });
        if (action === "wbgetentities") {
            assert.equal(
                q.get("props"),
                "labels|descriptions|aliases|sitelinks/urls",
            );
            assert.equal(q.get("languages"), "de|en");
            assert.equal(q.get("sitefilter"), "dewiki|enwiki");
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
    assert.equal(
        value(result).results[0].url,
        "https://www.wikidata.org/wiki/Q42",
    );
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

test("arXiv accepts old subject classes with uppercase and dots", async (t) => {
    mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(`<feed>
  <entry>
    <id>http://arxiv.org/abs/math.GT/0309136v2</id>
    <title>Old-style identifier</title>
    <published>2003-09-10T00:00:00Z</published>
    <updated>2003-09-10T00:00:00Z</updated>
    <summary>An old-style arXiv paper.</summary>
  </entry>
</feed>`),
    );
    const c = await client(t);
    const result = await call(c, "arxiv_paper", {
        id: "math.GT/0309136v2",
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).id, "math.GT/0309136");
    assert.equal(value(result).version, 2);
    assert.equal(value(result).url, "https://arxiv.org/abs/math.GT/0309136v2");
    assert.equal(
        value(result).pdf_url,
        "https://arxiv.org/pdf/math.GT/0309136v2",
    );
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

test("ClinicalTrials.gov search maps study fields and does not forward caller credentials", async (t) => {
    let url;
    mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        url = new URL(request.url);
        assert.equal(url.hostname, "clinicaltrials.gov");
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        return Response.json({
            totalCount: 1,
            studies: [
                {
                    protocolSection: {
                        identificationModule: {
                            nctId: "NCT00000001",
                            briefTitle: "Asthma study",
                        },
                        statusModule: {
                            overallStatus: "RECRUITING",
                            startDateStruct: { date: "2026-01" },
                        },
                        designModule: {
                            studyType: "INTERVENTIONAL",
                            phases: ["PHASE2"],
                            enrollmentInfo: { count: 120 },
                        },
                        conditionsModule: { conditions: ["Asthma"] },
                        sponsorCollaboratorsModule: {
                            leadSponsor: { name: "Example University" },
                        },
                    },
                },
            ],
            nextPageToken: "next-page",
        });
    });
    const c = await client(t);
    const result = await call(c, "clinicaltrials_search", {
        query: "asthma",
        status: "RECRUITING",
        limit: 2,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(url.pathname, "/api/v2/studies");
    assert.equal(url.searchParams.get("query.term"), "asthma");
    assert.equal(url.searchParams.get("filter.overallStatus"), "RECRUITING");
    assert.equal(url.searchParams.get("pageSize"), "2");
    assert.equal(url.searchParams.get("countTotal"), "true");
    assert.deepEqual(value(result), {
        totalCount: 1,
        studies: [
            {
                nctId: "NCT00000001",
                title: "Asthma study",
                status: "RECRUITING",
                studyType: "INTERVENTIONAL",
                phases: ["PHASE2"],
                conditions: ["Asthma"],
                sponsor: "Example University",
                enrollment: 120,
                startDate: "2026-01",
                completionDate: null,
                url: "https://clinicaltrials.gov/study/NCT00000001",
            },
        ],
    });
});

test("ClinicalTrials.gov search accepts expanded-access status filters", async (t) => {
    const statuses = [
        "AVAILABLE",
        "NO_LONGER_AVAILABLE",
        "TEMPORARILY_NOT_AVAILABLE",
        "APPROVED_FOR_MARKETING",
        "WITHHELD",
    ];
    const filters = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        const status = url.searchParams.get("filter.overallStatus");
        filters.push(status);
        return Response.json({
            studies: [
                {
                    protocolSection: {
                        statusModule: { overallStatus: status },
                        designModule: { studyType: "EXPANDED_ACCESS" },
                    },
                },
            ],
        });
    });
    const c = await client(t);
    for (const status of statuses) {
        const result = await call(c, "clinicaltrials_search", {
            query: "expanded access",
            status,
        });
        assert.notEqual(result.isError, true, status);
        assert.equal(value(result).studies[0].status, status);
        assert.equal(value(result).studies[0].studyType, "EXPANDED_ACCESS");
    }
    const unfiltered = await call(c, "clinicaltrials_search", {
        query: "expanded access",
    });
    assert.notEqual(unfiltered.isError, true);
    const invalid = await call(c, "clinicaltrials_search", {
        query: "expanded access",
        status: "OPEN",
    });
    assert.equal(invalid.isError, true);
    assert.deepEqual(filters, [...statuses, null]);
});

for (const modern of [false, true]) {
    test(`stateless ${modern ? "modern" : "legacy"} discovery`, async (t) => {
        const c = await client(t, modern);
        assert.deepEqual(
            (await c.listTools()).tools.map((t) => t.name).sort(),
            [
                "wikipedia_page",
                "wikipedia_search",
                "wikisource_search",
                "wikisource_page",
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
                "nasa_image_search",
                "get_indicator_data",
                "list_countries",
                "lookup_isbn",
                "crossref_search",
                "crossref_work",
                "pubchem_compound",
                "gbif_species",
                "gbif_occurrences",
                "uniprot_search",
                "clinicaltrials_search",
                "openlibrary_search",
                "preprint_lookup",
                "datacite_search",
                "datacite_doi",
                "cve_record",
                "federal_register_search",
                "openfda_drug_label",
            ].sort(),
        );
    });
}

test("federal_register_search applies filters, asks for compact fields and honors limit=1", async (t) => {
    let seen;
    mock.method(globalThis, "fetch", async (url, options) => {
        const target = new URL(String(url));
        const headers = new Headers(options?.headers);
        seen = { target, headers, options };
        assert.equal(target.origin, "https://www.federalregister.gov");
        assert.equal(target.pathname, "/api/v1/documents.json");
        assert.equal(
            target.searchParams.get("conditions[term]"),
            '"breach notification"',
        );
        assert.deepEqual(target.searchParams.getAll("conditions[agencies][]"), [
            "health-and-human-services-department",
        ]);
        assert.deepEqual(target.searchParams.getAll("conditions[type][]"), [
            "RULE",
        ]);
        assert.equal(
            target.searchParams.get("conditions[publication_date][gte]"),
            "2024-01-01",
        );
        assert.equal(
            target.searchParams.get("conditions[publication_date][lte]"),
            "2024-12-31",
        );
        assert.equal(target.searchParams.get("order"), "newest");
        assert.equal(target.searchParams.get("per_page"), "2");
        assert.deepEqual(target.searchParams.getAll("fields[]"), [
            "document_number",
            "title",
            "type",
            "publication_date",
            "agencies",
            "abstract",
            "html_url",
            "pdf_url",
            "citation",
        ]);
        assert.equal(headers.get("authorization"), null);
        assert.equal(headers.get("cookie"), null);
        assert.match(headers.get("user-agent"), /hello@pollinations.ai/);
        assert.equal(options?.redirect, "follow");
        return Response.json({
            count: 36,
            results: [
                {
                    document_number: "2024-12345",
                    title: "  Example   Rule  ",
                    type: "Rule",
                    publication_date: "2024-12-31",
                    citation: "89 FR 12345",
                    agencies: [
                        {
                            name: "Health and Human Services Department",
                            raw_name: "DEPARTMENT OF HEALTH AND HUMAN SERVICES",
                        },
                        {
                            raw_name:
                                "Administration for Children and Families",
                        },
                        { name: "Health and Human Services Department" },
                    ],
                    abstract: `  ${"Long abstract text. ".repeat(80)}  `,
                    html_url:
                        "https://www.federalregister.gov/documents/2024/12/31/2024-12345/example",
                    pdf_url: "javascript:alert(1)",
                },
                {
                    document_number: "2024-99999",
                    title: "Second document",
                },
            ],
        });
    });
    const c = await client(t);
    const result = await call(c, "federal_register_search", {
        query: '"breach notification"',
        agency: "health-and-human-services-department",
        document_type: "RULE",
        start_date: "2024-01-01",
        end_date: "2024-12-31",
        limit: 1,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const payload = value(result);
    assert.equal(payload.query, '"breach notification"');
    assert.equal(payload.agency, "health-and-human-services-department");
    assert.equal(payload.document_type, "RULE");
    assert.equal(payload.start_date, "2024-01-01");
    assert.equal(payload.end_date, "2024-12-31");
    assert.equal(payload.order, "newest");
    assert.equal(payload.total, 36);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results.length, 1);
    const [document] = payload.results;
    assert.equal(document.document_number, "2024-12345");
    assert.equal(document.title, "Example Rule");
    assert.equal(document.title_truncated, false);
    assert.equal(document.type, "Rule");
    assert.equal(document.publication_date, "2024-12-31");
    assert.equal(document.citation, "89 FR 12345");
    assert.deepEqual(document.agencies, [
        "Health and Human Services Department",
        "Administration for Children and Families",
    ]);
    assert.equal(document.abstract.length, 500);
    assert.equal(document.abstract_truncated, true);
    assert.equal(
        document.html_url,
        "https://www.federalregister.gov/documents/2024/12/31/2024-12345/example",
    );
    assert.equal(document.pdf_url, null);
    assert.equal(seen.target.searchParams.get("per_page"), "2");
});

test("federal_register_search validates dates and bounds before fetching and handles empty or malformed responses", async (t) => {
    let requests = 0;
    mock.method(globalThis, "fetch", async () => {
        requests += 1;
        return Response.json({ count: 0, results: [] });
    });
    const c = await client(t);
    for (const args of [
        { query: "x".repeat(301) },
        { agency: "Health and Human Services" },
        { agency: "health and human" },
        { document_type: "INVALID" },
        { start_date: "2024-02-30" },
        { end_date: "2024-13-01" },
        { start_date: "2024-12-31", end_date: "2024-01-01" },
        { limit: 0 },
        { limit: 21 },
        { query: "   " },
    ]) {
        const invalid = await call(c, "federal_register_search", args);
        assert.equal(invalid.isError, true, JSON.stringify(args));
    }
    assert.equal(requests, 0);
    const empty = await call(c, "federal_register_search", {
        query: "zzzz-no-such-document",
    });
    assert.notEqual(empty.isError, true, JSON.stringify(empty));
    assert.deepEqual(value(empty), {
        query: "zzzz-no-such-document",
        agency: null,
        document_type: null,
        start_date: null,
        end_date: null,
        order: "newest",
        total: 0,
        returned: 0,
        results: [],
    });
    assert.equal(requests, 1);
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => Response.json({}));
    const malformed = await call(c, "federal_register_search", {
        query: "artificial intelligence",
    });
    assert.equal(malformed.isError, true);
    assert.match(
        malformed.content[0].text,
        /Federal Register returned an unexpected response/,
    );
});

test("preprint_lookup returns the latest bioRxiv version with bounded metadata and version history", async (t) => {
    let seen;
    mock.method(globalThis, "fetch", async (url, options) => {
        const target = new URL(String(url));
        const headers = new Headers(options?.headers);
        seen = { target, headers, options };
        assert.equal(target.origin, "https://api.biorxiv.org");
        assert.equal(
            target.pathname,
            "/details/biorxiv/10.1101/2020.03.22.002386/na/json",
        );
        assert.equal(headers.get("authorization"), null);
        assert.equal(headers.get("cookie"), null);
        assert.match(headers.get("user-agent"), /hello@pollinations.ai/);
        assert.equal(options?.redirect, "follow");
        assert.ok(options?.signal instanceof AbortSignal);
        return Response.json({
            messages: [{ status: "ok" }],
            collection: [
                {
                    title: "Older title",
                    authors: "Author One; Author Two",
                    author_corresponding: "Author One",
                    author_corresponding_institution: "Institute",
                    doi: "10.1101/2020.03.22.002386",
                    date: "2020-03-22",
                    version: "1",
                    type: "new results",
                    license: "cc_by",
                    category: "systems biology",
                    published: "10.1038/s41586-020-2286-9",
                    abstract: "Old abstract",
                },
                {
                    title: "New title",
                    authors: Array.from(
                        { length: 22 },
                        (_, index) => `Author ${index + 1}`,
                    ).join("; "),
                    author_corresponding: "Author One",
                    author_corresponding_institution:
                        "  Institute   of Testing ",
                    doi: "10.1101/2020.03.22.002386",
                    date: "2020-03-27",
                    version: "3",
                    type: "new results",
                    license: "cc_by",
                    category: "systems biology",
                    published: "10.1038/s41586-020-2286-9",
                    abstract: `  ${"Long abstract text. ".repeat(150)}  `,
                },
                {
                    title: "Middle title",
                    authors: "Author One",
                    author_corresponding: "Author One",
                    author_corresponding_institution: "Institute",
                    doi: "10.1101/2020.03.22.002386",
                    date: "2020-03-23",
                    version: "2",
                    type: "new results",
                    license: "cc_by",
                    category: "systems biology",
                    published: "NA",
                    abstract: "v2",
                },
            ],
        });
    });
    const c = await client(t);
    const result = await call(c, "preprint_lookup", {
        server: "biorxiv",
        doi: "https://doi.org/10.1101/2020.03.22.002386",
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const payload = value(result);
    assert.equal(payload.server, "biorxiv");
    assert.equal(payload.doi, "10.1101/2020.03.22.002386");
    assert.equal(payload.versions_total, 3);
    assert.equal(payload.title, "New title");
    assert.equal(payload.authors.length, 20);
    assert.equal(payload.authors_total, 22);
    assert.equal(payload.authors_truncated, true);
    assert.equal(payload.corresponding_author, "Author One");
    assert.equal(payload.corresponding_institution, "Institute of Testing");
    assert.equal(payload.corresponding_institution_truncated, false);
    assert.equal(payload.category, "systems biology");
    assert.equal(payload.type, "new results");
    assert.equal(payload.license, "cc_by");
    assert.equal(payload.date, "2020-03-27");
    assert.equal(payload.version, "3");
    assert.equal(payload.published_doi, "10.1038/s41586-020-2286-9");
    assert.equal(
        payload.url,
        "https://www.biorxiv.org/content/10.1101/2020.03.22.002386v3",
    );
    assert.equal(payload.abstract.length, 2000);
    assert.equal(payload.abstract_truncated, true);
    assert.equal(payload.versions_truncated, false);
    assert.deepEqual(
        payload.versions.map((entry) => entry.version),
        ["3", "2", "1"],
    );
    assert.equal(payload.versions[1].published_doi, null);
    assert.equal(
        payload.versions[1].url,
        "https://www.biorxiv.org/content/10.1101/2020.03.22.002386v2",
    );
    assert.equal(
        seen.target.pathname,
        "/details/biorxiv/10.1101/2020.03.22.002386/na/json",
    );
});

test("preprint_lookup supports medRxiv and rejects bad or missing DOIs", async (t) => {
    let requests = 0;
    mock.method(globalThis, "fetch", async (url) => {
        requests += 1;
        const target = new URL(String(url));
        assert.equal(target.origin, "https://api.biorxiv.org");
        assert.equal(
            target.pathname,
            "/details/medrxiv/10.1101/2020.03.22.20041244/na/json",
        );
        return Response.json({
            messages: [{ status: "ok" }],
            collection: [
                {
                    title: "Delaying the COVID-19 epidemic in Australia",
                    authors: "Adekunle, A. I.; Meehan, M.",
                    author_corresponding: "Adeshina Israel Adekunle",
                    author_corresponding_institution: "James Cook University",
                    doi: "10.1101/2020.03.22.20041244",
                    date: "2020-03-27",
                    version: "1",
                    type: "PUBLISHAHEADOFPRINT",
                    license: "cc_by_nd",
                    category: "infectious diseases",
                    published: "10.1111/1753-6405.13016",
                    abstract: "Following the outbreak of SARS-CoV-2.",
                    server: "medRxiv",
                },
            ],
        });
    });
    const c = await client(t);
    const med = await call(c, "preprint_lookup", {
        server: "medrxiv",
        doi: "10.1101/2020.03.22.20041244",
    });
    assert.notEqual(med.isError, true, JSON.stringify(med));
    const payload = value(med);
    assert.equal(payload.server, "medrxiv");
    assert.equal(payload.versions_total, 1);
    assert.equal(payload.license, "cc_by_nd");
    assert.equal(payload.published_doi, "10.1111/1753-6405.13016");
    assert.equal(
        payload.url,
        "https://www.medrxiv.org/content/10.1101/2020.03.22.20041244v1",
    );
    assert.equal(requests, 1);
    for (const args of [
        { server: "biorxiv", doi: "https://example.com/x" },
        { server: "biorxiv", doi: "10.1101/foo..bar" },
        { server: "biorxiv", doi: "10.1101/." },
        { server: "medrxiv", doi: "not-a-doi" },
        { server: "biorxiv", doi: "" },
    ]) {
        const invalid = await call(c, "preprint_lookup", args);
        assert.equal(invalid.isError, true);
    }
    assert.equal(requests, 1);
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () =>
        Response.json({
            messages: [{ status: "no posts found" }],
            collection: [],
        }),
    );
    const missing = await call(c, "preprint_lookup", {
        server: "biorxiv",
        doi: "10.1101/2099.01.01.999999",
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /No biorxiv preprint found/);
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () =>
        Response.json({ collection: {} }),
    );
    const malformed = await call(c, "preprint_lookup", {
        server: "biorxiv",
        doi: "10.1101/2099.01.01.999999",
    });
    assert.equal(malformed.isError, true);
    assert.match(malformed.content[0].text, /unexpected response/);
});

test("nasa_image_search queries the fixed NASA library endpoint with compact metadata", async (t) => {
    let seen;
    mock.method(globalThis, "fetch", async (url, options) => {
        const target = new URL(url);
        const headers = new Headers(options?.headers);
        seen = { target, headers };
        assert.equal(target.origin, "https://images-api.nasa.gov");
        assert.equal(target.pathname, "/search");
        assert.equal(target.searchParams.get("q"), "apollo 11");
        assert.equal(target.searchParams.get("media_type"), "image");
        assert.equal(target.searchParams.get("page_size"), "2");
        assert.equal(target.searchParams.get("year_start"), "1969");
        assert.equal(target.searchParams.get("year_end"), "1972");
        assert.equal(headers.get("authorization"), null);
        assert.equal(headers.get("cookie"), null);
        assert.match(headers.get("user-agent"), /hello@pollinations.ai/);
        return Response.json({
            collection: {
                metadata: { total_hits: 42 },
                items: [
                    {
                        data: [
                            {
                                nasa_id: "jsc2007e034221",
                                title: "  Apollo 11   pre-launch ",
                                date_created: "1969-07-11T00:00:00Z",
                                center: "JSC",
                                keywords: Array.from(
                                    { length: 10 },
                                    (_, i) => `keyword-${i}`,
                                ),
                                description: `  ${"Apollo 11 mission description. ".repeat(30)}  `,
                            },
                        ],
                        links: [
                            {
                                href: "https://images-assets.nasa.gov/image/jsc2007e034221/jsc2007e034221~thumb.jpg",
                                rel: "preview",
                                render: "image",
                            },
                            {
                                href: "javascript:alert(1)",
                                rel: "alternate",
                            },
                        ],
                    },
                    {
                        data: [
                            {
                                nasa_id: "spaceship with/slash",
                                title: "Second image",
                                date_created: null,
                                center: "KSC",
                                keywords: [],
                                description: "Short.",
                            },
                        ],
                        links: [
                            {
                                href: "https://images-assets.nasa.gov/image/second~small.jpg",
                                rel: "alternate",
                                render: "image",
                            },
                        ],
                    },
                    { data: [{ title: "missing id" }], links: [] },
                ],
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "nasa_image_search", {
        query: "apollo 11",
        year_start: 1969,
        year_end: 1972,
        limit: 2,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const payload = value(result);
    assert.equal(payload.query, "apollo 11");
    assert.equal(payload.year_start, 1969);
    assert.equal(payload.year_end, 1972);
    assert.equal(payload.total, 42);
    assert.equal(payload.returned, 2);
    const [first, second] = payload.images;
    assert.equal(first.nasa_id, "jsc2007e034221");
    assert.equal(first.title, "Apollo 11 pre-launch");
    assert.equal(first.center, "JSC");
    assert.equal(first.keywords_truncated, true);
    assert.equal(first.keywords.length, 8);
    assert.equal(first.description_truncated, true);
    assert.equal(first.description.length, 500);
    assert.equal(
        first.thumbnail_url,
        "https://images-assets.nasa.gov/image/jsc2007e034221/jsc2007e034221~thumb.jpg",
    );
    assert.equal(
        first.page_url,
        "https://images.nasa.gov/details/jsc2007e034221",
    );
    assert.equal(
        second.page_url,
        "https://images.nasa.gov/details/spaceship%20with%2Fslash",
    );
    assert.equal(
        second.thumbnail_url,
        "https://images-assets.nasa.gov/image/second~small.jpg",
    );
    assert.equal(seen.target.searchParams.get("q"), "apollo 11");
});

test("nasa_image_search validates ranges before fetch and reports malformed or empty collections", async (t) => {
    let requests = 0;
    mock.method(globalThis, "fetch", async () => {
        requests += 1;
        return Response.json({
            collection: { metadata: { total_hits: 0 }, items: [] },
        });
    });
    const c = await client(t);
    for (const args of [
        { query: "mars", year_start: 1972, year_end: 1969 },
        { query: "   " },
        { query: "mars", limit: 21 },
    ]) {
        const result = await call(c, "nasa_image_search", args);
        assert.equal(result.isError, true);
    }
    assert.equal(requests, 0);
    const empty = await call(c, "nasa_image_search", { query: "nothing" });
    assert.notEqual(empty.isError, true);
    assert.deepEqual(value(empty), {
        query: "nothing",
        year_start: null,
        year_end: null,
        total: 0,
        returned: 0,
        images: [],
    });
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => Response.json({}));
    const malformed = await call(c, "nasa_image_search", { query: "mars" });
    assert.equal(malformed.isError, true);
    assert.match(malformed.content[0].text, /image collection/);
});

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

test("accepts multi-part and word Wikipedia edition codes", async (t) => {
    const hosts = [];
    mock.method(globalThis, "fetch", async (url) => {
        hosts.push(new URL(url).hostname);
        return Response.json({ pages: [] });
    });
    const c = await client(t);
    for (const language of [
        "simple",
        "test",
        "zh-min-nan",
        "be-x-old",
        "zh-classical",
    ]) {
        await call(c, "wikipedia_search", {
            query: "A",
            language,
            limit: 1,
        });
    }
    assert.deepEqual(hosts, [
        "simple.wikipedia.org",
        "test.wikipedia.org",
        "zh-min-nan.wikipedia.org",
        "be-x-old.wikipedia.org",
        "zh-classical.wikipedia.org",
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

test("full article truncation counts characters, not surrogate halves", async (t) => {
    const extract = `${"a".repeat(19_999)}😀`;
    mock.method(globalThis, "fetch", async () =>
        Response.json({ query: { pages: [{ title: "A", extract }] } }),
    );
    const c = await client(t);
    const result = value(
        await call(c, "wikipedia_page", { title: "A", full: true }),
    );
    assert.equal(result.text, extract);
    assert.equal(result.text.isWellFormed(), true);
    assert.equal(result.truncated, false);
});

test("full article without an extract returns empty text", async (t) => {
    mock.method(globalThis, "fetch", async () =>
        Response.json({ query: { pages: [{ title: "A" }] } }),
    );
    const c = await client(t);
    const result = value(
        await call(c, "wikipedia_page", { title: "A", full: true }),
    );
    assert.equal(result.text, "");
    assert.equal(result.truncated, false);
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
        [
            { query: { pages: [{ title: "Wikipedia:", invalid: true }] } },
            /Invalid Wikipedia page title/,
        ],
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
                            published: { "date-parts": [[2020, 1, 2]] },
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
                    "container-title": ["Genes &amp; Development"],
                    published: { "date-parts": [[2020, 1, 2]] },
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
    assert.equal(searchVal.works[0].published, "2020-01-02");
    assert.match(searchVal.works[0].abstract, /programmable RNA-guided/);

    const workRes = await call(c, "crossref_work", {
        doi: "10.1038/nature12373",
    });
    assert.notEqual(workRes.isError, true, JSON.stringify(workRes));
    const workVal = value(workRes);
    assert.equal(workVal.work.doi, "10.1038/nature12373");
    assert.equal(workVal.work.container, "Genes & Development");
    assert.equal(workVal.work.published, "2020-01-02");
});

test("CrossRef resolves encoded DOI links and preserves literal percent signs in bare DOIs", async (t) => {
    const legacy = "10.1000/(SICI)<135>;2-T#table";
    const literalPercent = "10.1000/price%25";
    const requests = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        requests.push(url.href);
        assert.equal(url.hostname, "api.crossref.org");
        assert.equal(url.searchParams.get("mailto"), "hello@pollinations.ai");
        const doi = decodeURIComponent(url.pathname.slice("/works/".length));
        if (doi !== legacy && doi !== literalPercent)
            return new Response("Not found", { status: 404 });
        return Response.json({
            message: { DOI: doi, title: ["Example work"] },
        });
    });

    const c = await client(t);
    const lookups = [
        [legacy, legacy],
        [
            "https://doi.org/10.1000/(SICI)%3C135%3E%3B2-T%23table?source=example#citation",
            legacy,
        ],
        [literalPercent, literalPercent],
        ["http://dx.doi.org/10.1000/price%2525", literalPercent],
    ];
    for (const [doi, expected] of lookups) {
        const result = await call(c, "crossref_work", { doi });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.equal(value(result).work.doi, expected);
    }
    assert.equal(requests[0], requests[1]);
    assert.equal(requests[2], requests[3]);
    const malformed = await call(c, "crossref_work", {
        doi: "https://doi.org/10.1000/%ZZ",
    });
    assert.equal(malformed.isError, true);
    assert.match(malformed.content[0].text, /invalid percent encoding/);
    assert.equal(requests.length, 4);
});

test("CrossRef abstracts are cut on character boundaries", async (t) => {
    const abstract = `${"a".repeat(7999)}😀`;
    mock.method(globalThis, "fetch", async () =>
        Response.json({
            message: {
                DOI: "10.1000/emoji",
                title: ["Emoji"],
                abstract,
            },
        }),
    );
    const c = await client(t);
    const result = value(
        await call(c, "crossref_work", { doi: "10.1000/emoji" }),
    );
    assert.equal(result.work.abstract, abstract);
    assert.equal(result.work.abstract.isWellFormed(), true);
});

test("self-closing break tags separate abstract words", () => {
    assert.equal(
        abstractToText("One<br/>Two<br />Three"),
        "One\n\nTwo\n\nThree",
    );
});

test("literal less-than comparisons stay in abstract text", () => {
    // Published abstracts contain comparisons such as "p < 0.05" and
    // "(<30%)"; the previous scanner treated every < as an opening tag and
    // dropped the following prose until the next >.
    assert.equal(
        abstractToText("rate < 0.05, p < .001 and 30% (<30%)"),
        "rate < 0.05, p < .001 and 30% (<30%)",
    );
    assert.equal(
        abstractToText("approach (0.72,<i>p</i>< 0.001)."),
        "approach (0.72,p< 0.001).",
    );
    assert.equal(abstractToText("A</⩾B"), "A</⩾B");
});

test("PubChem looks up by name, CID or InChIKey and rejects malformed identifiers before fetch", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        urls.push(String(input));
        assert.equal(new Headers(init.headers).get("authorization"), null);
        return Response.json({
            PropertyTable: {
                Properties: [
                    {
                        CID: 2244,
                        MolecularFormula: "C9H8O4",
                        MolecularWeight: "180.16",
                        ExactMass: "180.04225873",
                        InChIKey: "BSYNRYMUTXBXSQ-UHFFFAOYSA-N",
                        Title: "Aspirin",
                    },
                    { CID: 1, MolecularWeight: "1", ExactMass: "1" },
                ],
            },
        });
    });
    const c = await client(t);
    let result = await call(c, "pubchem_compound", {
        query: "acetylsalicylic acid",
        limit: 1,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result), {
        total: 2,
        compounds: [
            {
                CID: 2244,
                MolecularFormula: "C9H8O4",
                MolecularWeight: 180.16,
                ExactMass: 180.04225873,
                InChIKey: "BSYNRYMUTXBXSQ-UHFFFAOYSA-N",
                Title: "Aspirin",
                url: "https://pubchem.ncbi.nlm.nih.gov/compound/2244",
            },
        ],
    });
    await call(c, "pubchem_compound", { query: "2244", by: "cid" });
    await call(c, "pubchem_compound", {
        query: "BSYNRYMUTXBXSQ-UHFFFAOYSA-N",
        by: "inchikey",
    });
    const base = "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound";
    const props =
        "property/Title,IUPACName,MolecularFormula,MolecularWeight,ExactMass,SMILES,InChIKey,XLogP,TPSA,HBondDonorCount,HBondAcceptorCount,Charge/JSON";
    assert.deepEqual(urls, [
        `${base}/name/acetylsalicylic%20acid/${props}`,
        `${base}/cid/2244/${props}`,
        `${base}/inchikey/BSYNRYMUTXBXSQ-UHFFFAOYSA-N/${props}`,
    ]);
    for (const args of [
        { query: "../2244", by: "cid" },
        { query: "aspirin", by: "inchikey" },
    ]) {
        result = await call(c, "pubchem_compound", args);
        assert.equal(result.isError, true);
    }
    assert.equal(urls.length, 3);
});

test("GBIF resolves synonyms to the accepted taxon with classification, English names and occurrences", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        urls.push(url.href);
        assert.equal(new Headers(init.headers).get("authorization"), null);
        if (url.pathname === "/v1/species/match")
            return Response.json(
                url.searchParams.get("name") === "Canis vulpes"
                    ? {
                          usageKey: 8141224,
                          acceptedUsageKey: 5219243,
                          scientificName: "Canis vulpes Linnaeus, 1758",
                          rank: "SPECIES",
                          status: "SYNONYM",
                          confidence: 98,
                          matchType: "EXACT",
                          kingdom: "Animalia",
                          family: "Canidae",
                          genus: "Vulpes",
                          species: "Vulpes vulpes",
                      }
                    : { matchType: "NONE", synonym: false },
            );
        if (url.pathname === "/v1/occurrence/count") return Response.json(1234);
        return Response.json({
            results: [
                { vernacularName: "Red Fox", language: "eng" },
                { vernacularName: "Red Fox", language: "eng" },
                { vernacularName: "Rotfuchs", language: "deu" },
            ],
        });
    });
    const c = await client(t);
    const result = await call(c, "gbif_species", { name: "Canis vulpes" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result), {
        key: 5219243,
        matchedName: "Canis vulpes Linnaeus, 1758",
        matchType: "EXACT",
        confidence: 98,
        status: "SYNONYM",
        rank: "SPECIES",
        classification: {
            kingdom: "Animalia",
            family: "Canidae",
            genus: "Vulpes",
            species: "Vulpes vulpes",
        },
        englishNames: ["Red Fox"],
        occurrences: 1234,
        url: "https://www.gbif.org/species/5219243",
    });
    assert.deepEqual(urls, [
        "https://api.gbif.org/v1/species/match?name=Canis%20vulpes",
        "https://api.gbif.org/v1/occurrence/count?taxonKey=5219243",
        "https://api.gbif.org/v1/species/5219243/vernacularNames?limit=100",
    ]);
    const miss = await call(c, "gbif_species", { name: "red fox" });
    assert.equal(miss.isError, true);
    assert.match(
        miss.content[0].text,
        /No GBIF backbone match.*scientific name/,
    );
});

test("GBIF occurrence search filters, maps fields and requires a filter", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        urls.push(url);
        assert.equal(new Headers(init.headers).get("authorization"), null);
        return Response.json({
            count: 32480,
            offset: 0,
            limit: 2,
            endOfRecords: false,
            results: [
                {
                    key: 5938145577,
                    species: "Puma concolor",
                    scientificName: "Puma concolor (Linnaeus, 1771)",
                    acceptedScientificName: "Puma concolor (Linnaeus, 1771)",
                    country: "United States of America",
                    countryCode: "US",
                    decimalLatitude: 44.59237,
                    decimalLongitude: -121.27005,
                    coordinateUncertaintyInMeters: 10,
                    eventDate: "2024-05-06T12:30:25",
                    year: 2024,
                    basisOfRecord: "HUMAN_OBSERVATION",
                    datasetKey: "50c9509d-22c7-4a22-a47d-8c48425ef4a7",
                    datasetName: "iNaturalist Research-grade Observations",
                    institutionCode: "iNaturalist",
                    collectionCode: "Observations",
                    catalogNumber: "333239671",
                    occurrenceStatus: "PRESENT",
                    license: "CC_BY_NC_4_0",
                    recordedBy: "private-user",
                },
                { key: 777, species: "Puma concolor" },
            ],
        });
    });
    const c = await client(t);
    const result = await call(c, "gbif_occurrences", {
        species_key: 2435099,
        country: "us",
        year: 2024,
        limit: 2,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(urls.length, 1);
    assert.equal(
        `${urls[0].origin}${urls[0].pathname}`,
        "https://api.gbif.org/v1/occurrence/search",
    );
    assert.deepEqual(Object.fromEntries(urls[0].searchParams), {
        limit: "2",
        offset: "0",
        taxonKey: "2435099",
        country: "US",
        year: "2024",
        hasCoordinate: "true",
    });
    const output = value(result);
    assert.equal(output.count, 32480);
    assert.equal(output.offset, 0);
    assert.equal(output.limit, 2);
    assert.equal(output.endOfRecords, false);
    assert.deepEqual(output.occurrences, [
        {
            key: 5938145577,
            species: "Puma concolor",
            scientificName: "Puma concolor (Linnaeus, 1771)",
            acceptedScientificName: "Puma concolor (Linnaeus, 1771)",
            country: "United States of America",
            countryCode: "US",
            decimalLatitude: 44.59237,
            decimalLongitude: -121.27005,
            coordinateUncertaintyInMeters: 10,
            eventDate: "2024-05-06T12:30:25",
            year: 2024,
            basisOfRecord: "HUMAN_OBSERVATION",
            datasetKey: "50c9509d-22c7-4a22-a47d-8c48425ef4a7",
            datasetName: "iNaturalist Research-grade Observations",
            institutionCode: "iNaturalist",
            collectionCode: "Observations",
            catalogNumber: "333239671",
            occurrenceStatus: "PRESENT",
            license: "CC_BY_NC_4_0",
            url: "https://www.gbif.org/occurrence/5938145577",
        },
        {
            key: 777,
            species: "Puma concolor",
            scientificName: null,
            acceptedScientificName: null,
            country: null,
            countryCode: null,
            decimalLatitude: null,
            decimalLongitude: null,
            coordinateUncertaintyInMeters: null,
            eventDate: null,
            year: null,
            basisOfRecord: null,
            datasetKey: null,
            datasetName: null,
            institutionCode: null,
            collectionCode: null,
            catalogNumber: null,
            occurrenceStatus: null,
            license: null,
            url: "https://www.gbif.org/occurrence/777",
        },
    ]);
    assert.equal("recordedBy" in output.occurrences[0], false);

    urls.length = 0;
    const byName = await call(c, "gbif_occurrences", {
        scientific_name: "Puma concolor",
        with_coordinates: false,
        limit: 5,
        offset: 25,
    });
    assert.notEqual(byName.isError, true, JSON.stringify(byName));
    assert.equal(urls.length, 1);
    assert.deepEqual(Object.fromEntries(urls[0].searchParams), {
        limit: "5",
        offset: "25",
        scientificName: "Puma concolor",
    });

    const both = await call(c, "gbif_occurrences", {
        scientific_name: "Puma concolor",
        species_key: 2435099,
    });
    assert.equal(both.isError, true);
    assert.match(both.content[0].text, /not both/);
    const missing = await call(c, "gbif_occurrences", { year: 2024 });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /at least one/);
    const badCountry = await call(c, "gbif_occurrences", { country: "USA" });
    assert.equal(badCountry.isError, true);
    assert.equal(urls.length, 1);
});

test("GBIF occurrence search rejects an offset + limit past the last page", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input) => {
        urls.push(new URL(input));
        return Response.json({
            count: 1,
            offset: 100000,
            limit: 1,
            endOfRecords: true,
            results: [{ key: 1, license: "CC0_1_0" }],
        });
    });
    const c = await client(t);
    // GBIF refuses offset=100000&limit=25, so fail before spending a request.
    const over = await call(c, "gbif_occurrences", {
        species_key: 2435099,
        offset: 100000,
        limit: 25,
    });
    assert.equal(over.isError, true);
    assert.match(over.content[0].text, /offset \+ limit at 100001/);
    assert.match(over.content[0].text, /100025/);
    assert.equal(urls.length, 0);

    // The last page itself is allowed: offset 100000 + limit 1 == 100001.
    const last = await call(c, "gbif_occurrences", {
        species_key: 2435099,
        offset: 100000,
        limit: 1,
    });
    assert.notEqual(last.isError, true, JSON.stringify(last));
    assert.equal(urls.length, 1);
    assert.deepEqual(Object.fromEntries(urls[0].searchParams), {
        limit: "1",
        offset: "100000",
        taxonKey: "2435099",
        hasCoordinate: "true",
    });
});

test("UniProt search scopes organism and review status and keeps curated function text", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        urls.push(new URL(input));
        assert.equal(new Headers(init.headers).get("authorization"), null);
        return Response.json({
            results: [
                {
                    entryType: "UniProtKB reviewed (Swiss-Prot)",
                    primaryAccession: "P04637",
                    organism: { scientificName: "Homo sapiens", taxonId: 9606 },
                    proteinDescription: {
                        recommendedName: {
                            fullName: { value: "Cellular tumor antigen p53" },
                        },
                    },
                    genes: [{ geneName: { value: "TP53" } }],
                    comments: [
                        {
                            commentType: "FUNCTION",
                            texts: [{ value: "Acts as a tumor suppressor." }],
                        },
                    ],
                    sequence: { length: 393 },
                },
                {
                    entryType: "UniProtKB unreviewed (TrEMBL)",
                    primaryAccession: "A0A000",
                    proteinDescription: {
                        submissionNames: [
                            { fullName: { value: "p53 fragment" } },
                        ],
                    },
                    genes: [
                        {
                            orderedLocusNames: [{ value: "Rv0001" }],
                            orfNames: [{ value: "MTCY10H4.01" }],
                        },
                        { orfNames: [{ value: "PF3D7_0523000" }] },
                    ],
                },
            ],
        });
    });
    const c = await client(t);
    let result = await call(c, "uniprot_search", {
        query: "gene_exact:TP53",
        organism: 9606,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const [p53, fragment] = value(result).proteins;
    assert.deepEqual(p53, {
        accession: "P04637",
        reviewed: true,
        name: "Cellular tumor antigen p53",
        genes: ["TP53"],
        organism: "Homo sapiens",
        taxonId: 9606,
        length: 393,
        function: "Acts as a tumor suppressor.",
        functionTruncated: false,
        url: "https://www.uniprot.org/uniprotkb/P04637",
    });
    assert.equal(fragment.name, "p53 fragment");
    assert.equal(fragment.reviewed, false);
    assert.deepEqual(fragment.genes, ["Rv0001", "PF3D7_0523000"]);
    assert.equal(fragment.function, null);
    result = await call(c, "uniprot_search", {
        query: "insulin",
        reviewed: false,
        limit: 2,
    });
    assert.equal(urls[0].hostname, "rest.uniprot.org");
    assert.equal(
        urls[0].searchParams.get("query"),
        "(gene_exact:TP53) AND organism_id:9606 AND reviewed:true",
    );
    assert.equal(urls[0].searchParams.get("size"), "5");
    assert.equal(urls[1].searchParams.get("query"), "(insulin)");
    assert.equal(urls[1].searchParams.get("size"), "2");
});

test("UniProt cuts function text on code points, not UTF-16 units", async (t) => {
    mock.method(globalThis, "fetch", async () =>
        Response.json({
            results: [
                {
                    entryType: "UniProtKB reviewed (Swiss-Prot)",
                    primaryAccession: "P04637",
                    proteinDescription: {
                        recommendedName: {
                            fullName: { value: "Cellular tumor antigen p53" },
                        },
                    },
                    comments: [
                        {
                            commentType: "FUNCTION",
                            texts: [
                                {
                                    value: `${"a".repeat(1499)}\u{1F600}tail`,
                                },
                            ],
                        },
                    ],
                },
            ],
        }),
    );
    const c = await client(t);
    const result = await call(c, "uniprot_search", { query: "TP53" });
    const protein = value(result).proteins[0];
    assert.equal([...protein.function].length, 1500);
    assert.equal([...protein.function].at(-1), "\u{1F600}");
    assert.equal(protein.function.isWellFormed(), true);
    assert.equal(protein.functionTruncated, true);
});

test("openlibrary_search formats books, authors, ISBNs, and Open Library URLs", async (t) => {
    const urls = [];
    mock.method(globalThis, "fetch", async (url) => {
        urls.push(String(url));
        return Response.json({
            numFound: 1,
            docs: [
                {
                    key: "/works/OL123W",
                    title: "Designing Data-Intensive Applications",
                    author_name: ["Martin Kleppmann"],
                    first_publish_year: 2017,
                    isbn: ["9781449373320"],
                    subject: ["Distributed systems", "Databases"],
                },
            ],
        });
    });

    const c = await client(t);
    const res = await call(c, "openlibrary_search", {
        query: "Designing Data-Intensive Applications",
        limit: 5,
    });
    assert.notEqual(res.isError, true, JSON.stringify(res));
    const parsed = value(res);
    assert.equal(parsed.num_found, 1);
    assert.equal(
        parsed.books[0].title,
        "Designing Data-Intensive Applications",
    );
    assert.deepEqual(parsed.books[0].authors, ["Martin Kleppmann"]);
    assert.equal(parsed.books[0].url, "https://openlibrary.org/works/OL123W");
    assert.match(urls[0], /^https:\/\/openlibrary\.org\/search\.json\?q=/);
});

test("DataCite search finds a title with a colon and keeps field searches", async (t) => {
    const queries = [];
    mock.method(globalThis, "fetch", async (input) => {
        const query = new URL(input).searchParams.get("query");
        queries.push(query);
        const found = query !== "Data from: soil";
        return Response.json({
            meta: { total: found ? 1 : 0 },
            data: found ? [{ id: "10.5061/dryad.1", attributes: {} }] : [],
        });
    });
    const c = await client(t);
    const search = async (query) =>
        value(await call(c, "datacite_search", { query }));
    const title = await search("Data from: soil");
    assert.equal(title.query, "Data from: soil");
    assert.equal(title.total, 1);
    await search("publisher: Zenodo");
    assert.deepEqual(queries, [
        "Data from: soil",
        "Data from\\: soil",
        "publisher: Zenodo",
    ]);
});

test("DataCite search supports resource_type filtering and formats dataset and software DOI lookups", async (t) => {
    const requests = [];
    mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        requests.push(url);
        assert.equal(url.hostname, "api.datacite.org");
        assert.equal(new Headers(init.headers).get("authorization"), null);
        if (url.pathname === "/dois") {
            assert.equal(url.searchParams.get("query"), "climate model");
            assert.equal(url.searchParams.get("page[size]"), "3");
            assert.equal(url.searchParams.get("resource-type-id"), "dataset");
            return Response.json({
                meta: { total: 42 },
                data: [
                    {
                        id: "10.5281/zenodo.1234567",
                        type: "dois",
                        attributes: {
                            doi: "10.5281/zenodo.1234567",
                            titles: [{ title: "Global Climate Dataset" }],
                            creators: [
                                { givenName: "Ada", familyName: "Lovelace" },
                                { name: "Climate Consortium" },
                            ],
                            publisher: "Zenodo",
                            publicationYear: 2024,
                            types: { resourceTypeGeneral: "Dataset" },
                            url: "https://zenodo.org/records/1234567",
                            citationCount: 19,
                        },
                    },
                ],
            });
        }
        if (url.pathname === "/dois/10.5281%2Fzenodo.1234567") {
            return Response.json({
                data: {
                    id: "10.5281/zenodo.1234567",
                    type: "dois",
                    attributes: {
                        doi: "10.5281/zenodo.1234567",
                        titles: [{ title: "Global Climate Dataset" }],
                        creators: [
                            { givenName: "Ada", familyName: "Lovelace" },
                            { name: "Climate Consortium" },
                        ],
                        publisher: { name: "Zenodo" },
                        publicationYear: 2024,
                        types: { resourceTypeGeneral: "Dataset" },
                        url: "https://zenodo.org/records/1234567",
                        rightsList: [
                            {
                                rights: "Creative Commons Attribution 4.0 International",
                                rightsIdentifier: "cc-by-4.0",
                            },
                        ],
                        version: "2.1.0",
                        citationCount: 19,
                        descriptions: [
                            {
                                descriptionType: "Other",
                                description: "Supplementary notes",
                            },
                            {
                                descriptionType: "Abstract",
                                description:
                                    "<p>High-resolution climate observations.</p>",
                            },
                        ],
                        subjects: [
                            { subject: "climate" },
                            { subject: "earth science" },
                        ],
                    },
                },
            });
        }
        return new Response("Not found", { status: 404 });
    });

    const c = await client(t);
    const searchRes = await call(c, "datacite_search", {
        query: "  climate model  ",
        resource_type: "dataset",
        limit: 3,
    });
    assert.notEqual(searchRes.isError, true, JSON.stringify(searchRes));
    const searchVal = value(searchRes);
    assert.equal(searchVal.query, "climate model");
    assert.equal(searchVal.total, 42);
    assert.deepEqual(searchVal.results, [
        {
            doi: "10.5281/zenodo.1234567",
            title: "Global Climate Dataset",
            creators: ["Ada Lovelace", "Climate Consortium"],
            publisher: "Zenodo",
            year: 2024,
            resourceType: "Dataset",
            url: "https://zenodo.org/records/1234567",
            citationCount: 19,
        },
    ]);

    for (const doiInput of [
        "10.5281/zenodo.1234567",
        "https://doi.org/10.5281/zenodo.1234567",
        "https://doi.org/10.5281/zenodo.1234567?utm_source=example",
        "https://doi.org/10.5281/zenodo.1234567#citation",
        "https://doi.org/10.5281%2Fzenodo.1234567",
        "https://doi.org/10.5281/zenodo.1234567?utm_source=example#citation",
    ]) {
        const doiRes = await call(c, "datacite_doi", { doi: doiInput });
        assert.notEqual(doiRes.isError, true, JSON.stringify(doiRes));
        assert.deepEqual(value(doiRes), {
            doi: "10.5281/zenodo.1234567",
            title: "Global Climate Dataset",
            creators: ["Ada Lovelace", "Climate Consortium"],
            publisher: "Zenodo",
            year: 2024,
            resourceType: "Dataset",
            url: "https://zenodo.org/records/1234567",
            license: "cc-by-4.0",
            version: "2.1.0",
            citationCount: 19,
            description: "High-resolution climate observations.",
            subjects: ["climate", "earth science"],
        });
    }
    assert.equal(requests.length, 7);
});

test("DataCite search accepts every DataCite resource type", async (t) => {
    const types = [];
    mock.method(globalThis, "fetch", async (input) => {
        types.push(new URL(input).searchParams.get("resource-type-id"));
        return Response.json({ meta: { total: 0 }, data: [] });
    });
    const c = await client(t);
    for (const resource_type of ["journal-article", "dissertation", "image"]) {
        const res = await call(c, "datacite_search", {
            query: "x",
            resource_type,
        });
        assert.notEqual(res.isError, true, JSON.stringify(res));
    }
    assert.deepEqual(types, ["journal-article", "dissertation", "image"]);
});

test("DataCite truncates abstracts on code points, not UTF-16 units", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        assert.equal(new URL(input).hostname, "api.datacite.org");
        return Response.json({
            data: {
                attributes: {
                    titles: [{ title: "Long abstract" }],
                    descriptions: [
                        {
                            descriptionType: "Abstract",
                            description: "a".repeat(7999) + "\u{1F600}",
                        },
                    ],
                },
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "datacite_doi", {
        doi: "10.5281/zenodo.1",
    });
    const description = value(result).description;
    assert.equal([...description].length, 8000);
    assert.equal([...description].at(-1), "\u{1F600}");
});

test("DataCite keeps comparison text in descriptions", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        assert.equal(new URL(input).hostname, "api.datacite.org");
        return Response.json({
            data: {
                attributes: {
                    titles: [{ title: "Comparison" }],
                    descriptions: [
                        {
                            descriptionType: "Abstract",
                            description:
                                "Effect p<0.05 vs control p>0.01 and more.",
                        },
                    ],
                },
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "datacite_doi", {
        doi: "10.5281/zenodo.1",
    });
    assert.equal(
        value(result).description,
        "Effect p<0.05 vs control p>0.01 and more.",
    );
});

test("DataCite rejects invalid DOIs, path traversal and bad queries before fetch", async (t) => {
    let count = 0;
    mock.method(globalThis, "fetch", async () => {
        count++;
        throw new Error("unexpected fetch");
    });
    const c = await client(t);

    for (const doi of [
        "not-a-doi",
        "../etc/passwd",
        "10.5281/../other",
        "10.5281/%2e%2e/other",
        "https://doi.org/10.5281/%2e%2e/other",
        "https://doi.org/10.5281/zenodo%3Ffoo=bar",
        "https://doi.org/10.5281/zenodo.%zz",
        "10.5281/zenodo?foo=bar",
        "10.5281/zenodo#frag",
        "10.5281/zenodo\\escape",
        "10.123/short-prefix",
        "   ",
    ]) {
        const result = await call(c, "datacite_doi", { doi }).catch(() => ({
            isError: true,
        }));
        assert.equal(
            result.isError,
            true,
            `expected rejection for DOI: ${doi}`,
        );
    }

    for (const args of [
        { query: "   " },
        { query: "a".repeat(301) },
        { query: "climate", resource_type: "invalid" },
        { query: "climate", limit: 21 },
    ]) {
        const result = await call(c, "datacite_search", args).catch(() => ({
            isError: true,
        }));
        assert.equal(
            result.isError,
            true,
            `expected rejection for search: ${JSON.stringify(args)}`,
        );
    }

    assert.equal(count, 0);
});

test("abstract cutting counts characters and preserves surrogate pairs", () => {
    const atLimit = `${"a".repeat(7999)}😀`;
    assert.equal(abstractToText(atLimit), atLimit);

    const emojiOnly = "😀".repeat(5000);
    assert.equal(abstractToText(emojiOnly), emojiOnly);
});

test("CrossRef and DataCite keep comparison text", async (t) => {
    const text = "Effect p<0.05 vs control p>0.01 and more.";
    mock.method(globalThis, "fetch", async (input) =>
        new URL(input).hostname === "api.crossref.org"
            ? Response.json({
                  message: {
                      DOI: "10.1000/comparison",
                      title: ["Comparison"],
                      abstract: `<jats:p>${text}</jats:p>`,
                  },
              })
            : Response.json({
                  data: {
                      id: "10.5281/zenodo.1",
                      attributes: {
                          doi: "10.5281/zenodo.1",
                          titles: [{ title: "Comparison" }],
                          descriptions: [
                              {
                                  description: text,
                                  descriptionType: "Abstract",
                              },
                          ],
                      },
                  },
              }),
    );
    const c = await client(t);
    const cross = value(
        await call(c, "crossref_work", { doi: "10.1000/comparison" }),
    );
    assert.equal(cross.work.abstract, text);
    const data = value(
        await call(c, "datacite_doi", { doi: "10.5281/zenodo.1" }),
    );
    assert.equal(data.description, text);
});

test("hostile unclosed-markup metadata strips in bounded time, not quadratically", async (t) => {
    const hostile = "<a".repeat(128000); // 256 KiB of unclosed markers
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (url.hostname === "api.crossref.org") {
            return Response.json({
                message: {
                    DOI: "10.1000/hostile",
                    title: ["Hostile"],
                    abstract: hostile,
                },
            });
        }
        if (url.hostname === "api.datacite.org") {
            return Response.json({
                data: {
                    id: "10.5281/zenodo.hostile",
                    type: "dataset",
                    attributes: {
                        doi: "10.5281/zenodo.hostile",
                        titles: [{ title: "Hostile" }],
                        descriptions: [
                            {
                                description: hostile,
                                descriptionType: "Abstract",
                            },
                        ],
                        publisher: "Zenodo",
                        publicationYear: 2026,
                        creators: [],
                    },
                },
            });
        }
        return new Response("Not found", { status: 404 });
    });

    const c = await client(t);
    let t0 = process.hrtime.bigint();
    const cross = value(
        await call(c, "crossref_work", { doi: "10.1000/hostile" }),
    );
    let t1 = process.hrtime.bigint();
    const crossMs = Number(t1 - t0) / 1e6;
    assert.equal(cross.work.doi, "10.1000/hostile");

    t0 = process.hrtime.bigint();
    const data = value(
        await call(c, "datacite_doi", { doi: "10.5281/zenodo.hostile" }),
    );
    t1 = process.hrtime.bigint();
    const dataMs = Number(t1 - t0) / 1e6;
    assert.equal(data.doi, "10.5281/zenodo.hostile");

    // The quadratic <[^>]+> strip burns >10 s of CPU on a 256 KiB
    // unclosed-marker body (the fetch cap allows 512 KiB); the linear
    // strip finishes in milliseconds.
    assert.ok(crossMs < 2000, `crossref strip took ${crossMs} ms`);
    assert.ok(dataMs < 2000, `datacite strip took ${dataMs} ms`);
});

test("CrossRef does not mistake DOI registration for publication", async (t) => {
    const items = [
        {
            DOI: "10.1000/unknown",
            created: { "date-parts": [[2026, 12, 1]] },
        },
        {
            DOI: "10.1000/issued",
            issued: { "date-parts": [[1984]] },
            created: { "date-parts": [[2026]] },
        },
        {
            DOI: "10.1000/published",
            published: { "date-parts": [[2020, 1, 2]] },
            created: { "date-parts": [[2026]] },
        },
        {
            DOI: "10.1000/null-issued",
            issued: { "date-parts": [[null]] },
            created: { "date-parts": [[2026]] },
        },
    ];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (url.pathname === "/works") {
            return Response.json({ message: { items } });
        }
        return Response.json({ message: items[0] });
    });
    const c = await client(t);
    const search = await call(c, "crossref_search", { query: "dates" });
    assert.notEqual(search.isError, true, JSON.stringify(search));
    assert.deepEqual(
        value(search).works.map((work) => work.published),
        [null, "1984", "2020-01-02", null],
    );
    const detail = await call(c, "crossref_work", {
        doi: "10.1000/unknown",
    });
    assert.notEqual(detail.isError, true, JSON.stringify(detail));
    assert.equal(value(detail).work.published, null);
});

test("CrossRef partial null date-parts do not render as 'null'", async (t) => {
    const items = [
        {
            DOI: "10.1000/partial-month",
            published: { "date-parts": [[2020, null, 2]] },
        },
        {
            DOI: "10.1000/partial-year-only",
            published: { "date-parts": [[2020, null]] },
        },
    ];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (url.pathname === "/works") {
            return Response.json({ message: { items } });
        }
        return Response.json({ message: items[0] });
    });
    const c = await client(t);
    const search = await call(c, "crossref_search", { query: "dates" });
    assert.notEqual(search.isError, true, JSON.stringify(search));
    assert.deepEqual(
        value(search).works.map((work) => work.published),
        ["2020", "2020"],
    );
});

test("World Bank keeps countries separate when ISO3 codes are empty", async (t) => {
    mock.method(globalThis, "fetch", async () =>
        Response.json([
            {},
            [
                {
                    countryiso3code: "",
                    country: { id: "JP", value: "Japan" },
                    date: "2021",
                    value: 1,
                },
                {
                    countryiso3code: "",
                    country: { id: "US", value: "United States" },
                    date: "2021",
                    value: 2,
                },
                {
                    countryiso3code: "BRA",
                    country: { id: "BR", value: "Brazil" },
                    date: "2021",
                    value: 3,
                },
            ],
        ]),
    );
    const result = await call(await client(t), "get_indicator_data", {
        indicator: "SP.POP.TOTL",
        countries: ["JP", "US", "BR"],
        start_year: 2021,
        end_year: 2021,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result).countries, [
        {
            country: "Japan",
            country_code: "JP",
            observations: [{ year: "2021", value: 1 }],
        },
        {
            country: "United States",
            country_code: "US",
            observations: [{ year: "2021", value: 2 }],
        },
        {
            country: "Brazil",
            country_code: "BRA",
            observations: [{ year: "2021", value: 3 }],
        },
    ]);
});

test("abstract entity decoding preserves unknown names from Object.prototype", () => {
    assert.equal(
        abstractToText("<p>A &constructor; &amp; &unknown; B</p>"),
        "A &constructor; & &unknown; B",
    );
    assert.equal(abstractToText("&#65; &#x42; &lt;"), "A B <");
});

test("get_article accepts legacy publisher DOIs with SICI punctuation", async (t) => {
    const doi =
        "10.1002/(sici)1522-2683(20000301)21:5<889::aid-elps889>3.0.co;2-u";
    const request = mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, "www.ebi.ac.uk");
        assert.equal(url.searchParams.get("query"), `DOI:"${doi}"`);
        return Response.json({
            resultList: {
                result: [{ id: "10768773", source: "MED", doi }],
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "get_article", { id: doi });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(value(result).doi, doi);
    assert.equal(value(result).id, "10768773");
    const invalid = await call(c, "get_article", { id: '10.1002/a"b' });
    assert.equal(invalid.isError, true);
    assert.equal(request.mock.callCount(), 1);
});

test("RFC section truncation distinguishes exact boundaries from omitted lines", () => {
    const section = "1.  Introduction\nText";
    const next = "\n2.  Next\nOther";
    for (const text of [section, section + next]) {
        const result = extractSection(text, { section: "1", maxLines: 2 });
        assert.equal(result.content, section);
        assert.equal(result.truncated, false);
    }
    for (const extra of ["\nMore text", "\n1.1.  Subsection"]) {
        const result = extractSection(section + extra + next, {
            section: "1",
            maxLines: 2,
        });
        assert.equal(result.content, section);
        assert.equal(result.truncated, true);
    }
});

test("rfc_section finds the indented subsection headings of older RFCs", () => {
    const text = [
        "1.  INTRODUCTION",
        "",
        "   1.1  The Internet Architecture ............. 6",
        "",
        "   1.1  The Internet Architecture",
        "      This is described in Section",
        "      1.2.  It has more.",
        "",
        "      1.1.1  Internet Hosts",
        "",
        '   1.2  "QUOTE" Command',
        "",
        "2.  LINK LAYER",
        "",
        "C. Constants",
        "",
        "    C.1 Global parameters",
        "",
        "    C.2 Area parameters",
    ].join("\n");
    const read = (section) => {
        const { startLine, endLine } = extractSection(text, { section });
        return [startLine, endLine];
    };
    assert.deepEqual(read("1.1"), [5, 10]);
    assert.deepEqual(read("1.1.1"), [9, 10]);
    assert.deepEqual(read("1.2"), [11, 12]);
    assert.deepEqual(read("1"), [1, 12]);
    assert.deepEqual(read("C.1"), [17, 18]);
    assert.deepEqual(read("C.2"), [19, 19]);
});

test("rfc_section finds indented headings that start with punctuation", () => {
    const text = [
        "     2.  NOTATIONAL CONVENTIONS",
        "",
        "     2.2.  RULE1 / RULE2:  ALTERNATIVES",
        "",
        "     2.3.  (RULE1 RULE2):  LOCAL ALTERNATIVES",
        "",
        "     2.4.  *RULE:  REPETITION",
        "",
        "     2.5.  [RULE]:  OPTIONAL",
        "",
        "     2.7.  #RULE:  LISTS",
        "",
        "     2.8.  ; COMMENTS",
    ].join("\n");
    for (const [section, line] of [
        ["2.3", 5],
        ["2.4", 7],
        ["2.5", 9],
        ["2.7", 11],
        ["2.8", 13],
    ]) {
        assert.equal(extractSection(text, { section }).startLine, line);
    }
});

test("rfc_section finds indented top-level headings of older RFCs", () => {
    const text = [
        "     RFC #  822",
        "",
        "     1.  INTRODUCTION ...........................................    1",
        "",
        "         1.1.  Scope ............................................    1",
        "",
        "     2.  NOTATIONAL CONVENTIONS .................................    3",
        "",
        "     1.  INTRODUCTION",
        "",
        "         1.1.  SCOPE",
        "",
        "              This standard specifies a syntax.",
        "",
        "     2.  NOTATIONAL CONVENTIONS",
        "",
        "             This specification uses ABNF.",
        "",
        "     A.  EXAMPLES",
        "",
        "             Example text.",
        "",
        "     B.  SIMPLE FIELD PARSING",
        "",
        "             Parse text.",
    ].join("\n");
    const read = (section) => {
        const { startLine, endLine } = extractSection(text, { section });
        return [startLine, endLine];
    };
    assert.deepEqual(read("1"), [9, 14]);
    assert.deepEqual(read("1.1"), [11, 14]);
    assert.deepEqual(read("2"), [15, 18]);
    assert.deepEqual(read("A"), [19, 22]);
});

test("RFC sections keep Appendix-prefixed descendants until the next sibling", () => {
    const text = [
        "Appendix A.  Example Messages",
        "Appendix A.1.  Addressing Examples",
        "Appendix A.1.1.  Simple Addressing",
        "First example.",
        "Appendix A.1.2.  Mailboxes",
        "Second example.",
        "Appendix A.2.  Reply Messages",
        "Reply example.",
        "Appendix B.  Differences",
    ].join("\n");
    const parent = extractSection(text, { section: "A" });
    assert.match(parent.content, /Reply example/);
    assert.doesNotMatch(parent.content, /Appendix B/);
    const subsection = extractSection(text, { section: "A.1" });
    assert.match(subsection.content, /Second example/);
    assert.doesNotMatch(subsection.content, /Appendix A\.2/);
    assert.equal(subsection.truncated, false);
    assert.equal(
        extractSection(text, { section: "A.1", maxLines: 1 }).truncated,
        true,
    );
});

test("RFC sections recognize colon-delimited appendix titles", () => {
    const text = [
        "Appendix A: Example",
        "A.1.  First example",
        "Example text.",
        "Appendix B: Another example",
    ].join("\n");
    const result = extractSection(text, { section: "A" });
    assert.match(result.content, /Example text/);
    assert.doesNotMatch(result.content, /Appendix B/);
    assert.equal(result.truncated, false);
});

test("World Bank returns an empty result for a date range with no rows", async (t) => {
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        assert.equal(url.searchParams.get("date"), "2099:2099");
        return Response.json([
            {
                page: 0,
                pages: 0,
                per_page: 0,
                total: 0,
                sourceid: null,
                lastupdated: null,
            },
            null,
        ]);
    });
    const result = await call(await client(t), "get_indicator_data", {
        indicator: "SP.POP.TOTL",
        countries: ["US"],
        start_year: 2099,
        end_year: 2099,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result), {
        indicator: { code: "SP.POP.TOTL", name: null, unit: null },
        countries: [],
        requested_countries: ["US"],
        years: { start: 2099, end: 2099 },
    });
});

test("World Bank still rejects missing rows when the response reports data", async (t) => {
    mock.method(globalThis, "fetch", async () =>
        Response.json([{ page: 1, pages: 1, total: 1 }, null]),
    );
    const result = await call(await client(t), "get_indicator_data", {
        indicator: "SP.POP.TOTL",
        countries: ["US"],
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /World Bank rejected the request/);
});

test("get_article extracts #text from Europe PMC pubType objects", async (t) => {
    mock.method(globalThis, "fetch", async () =>
        Response.json({
            resultList: {
                result: [
                    {
                        id: "12345",
                        source: "MED",
                        pmid: "12345",
                        title: "Example paper",
                        pubTypeList: {
                            pubType: ["Journal Article", { "#text": "Review" }],
                        },
                    },
                ],
            },
        }),
    );
    const result = await call(await client(t), "get_article", {
        id: "12345",
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(value(result).publication_types, [
        "Journal Article",
        "Review",
    ]);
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
                                changes: Array.from({ length: 12 }, (_, k) => ({
                                    at: `2.${k}`,
                                    status: "unaffected",
                                })),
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
        affectedByOthers: [],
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
test("cve_record keeps packageName-only affected entries like CVE-2024-3094 xz", async (t) => {
    mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        assert.equal(url.hostname, "cveawg.mitre.org");
        assert.equal(url.pathname, "/api/cve/CVE-2024-3094");
        return Response.json({
            dataType: "CVE_RECORD",
            dataVersion: "5.1",
            cveMetadata: {
                state: "PUBLISHED",
                cveId: "CVE-2024-3094",
                assignerShortName: "redhat",
            },
            containers: {
                cna: {
                    descriptions: [
                        {
                            lang: "en",
                            value: "Malicious code was discovered in the upstream tarballs of xz, starting with version 5.6.0.",
                        },
                    ],
                    affected: [
                        {
                            packageName: "xz",
                            collectionURL:
                                "https://github.com/tukaani-project/xz",
                            platforms: ["Linux"],
                            defaultStatus: "unaffected",
                            versions: [
                                { version: "5.6.0", status: "affected" },
                                { version: "5.6.1", status: "affected" },
                            ],
                        },
                        {
                            vendor: "Red Hat",
                            product: "Red Hat Enterprise Linux 9",
                            packageName: "xz",
                            collectionURL:
                                "https://access.redhat.com/downloads/content/package-browser/",
                            defaultStatus: "unaffected",
                        },
                        {
                            vendor: "n/a",
                            product: "n/a",
                            versions: [{ version: "n/a", status: "affected" }],
                        },
                    ],
                    references: [],
                },
            },
        });
    });
    const c = await client(t);
    const result = await call(c, "cve_record", { cve: "CVE-2024-3094" });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const record = value(result);
    assert.equal(record.affectedTotal, 2);
    assert.equal(record.affectedTruncated, false);
    assert.deepEqual(record.affected, [
        {
            vendor: null,
            product: null,
            packageName: "xz",
            collectionURL: "https://github.com/tukaani-project/xz",
            platforms: ["Linux"],
            defaultStatus: "unaffected",
            versionsTotal: 2,
            versionsTruncated: false,
            versions: [
                {
                    version: "5.6.0",
                    status: "affected",
                    lessThan: null,
                    lessThanOrEqual: null,
                    versionType: null,
                    changesTotal: 0,
                    changesTruncated: false,
                    changes: [],
                },
                {
                    version: "5.6.1",
                    status: "affected",
                    lessThan: null,
                    lessThanOrEqual: null,
                    versionType: null,
                    changesTotal: 0,
                    changesTruncated: false,
                    changes: [],
                },
            ],
        },
        {
            vendor: "Red Hat",
            product: "Red Hat Enterprise Linux 9",
            packageName: "xz",
            collectionURL:
                "https://access.redhat.com/downloads/content/package-browser/",
            defaultStatus: "unaffected",
            versionsTotal: 0,
            versionsTruncated: false,
            versions: [],
        },
    ]);
});

test("cve_record lists affected products from other publishers like CVE-2023-44487", async (t) => {
    const siemens = Array.from({ length: 12 }, (_, i) => ({
        vendor: "Siemens",
        product: `Product ${i}`,
        defaultStatus: "unknown",
        versions: [{ version: "0", lessThan: "V3.0", status: "affected" }],
    }));
    mock.method(globalThis, "fetch", async () =>
        Response.json({
            cveMetadata: { state: "PUBLISHED", cveId: "CVE-2023-44487" },
            containers: {
                cna: {
                    affected: [
                        {
                            vendor: "n/a",
                            product: "n/a",
                            versions: [{ version: "n/a", status: "affected" }],
                        },
                    ],
                },
                adp: [
                    {
                        providerMetadata: { shortName: "CISA-ADP" },
                        affected: [
                            {
                                vendor: "ietf",
                                product: "http",
                                defaultStatus: "unknown",
                                versions: [
                                    { version: "2.0", status: "affected" },
                                ],
                            },
                        ],
                    },
                    { providerMetadata: { shortName: "CVE" } },
                    {
                        providerMetadata: { shortName: "siemens-SADP" },
                        affected: siemens,
                    },
                ],
            },
        }),
    );
    const c = await client(t);
    const record = value(
        await call(c, "cve_record", { cve: "CVE-2023-44487" }),
    );
    assert.equal(record.affectedTotal, 0);
    const [cisa, other] = record.affectedByOthers;
    assert.equal(record.affectedByOthers.length, 2);
    assert.equal(cisa.publisher, "CISA-ADP");
    assert.equal(cisa.total, 1);
    assert.equal(cisa.truncated, false);
    assert.equal(cisa.items[0].product, "http");
    assert.equal(cisa.items[0].versions[0].version, "2.0");
    assert.equal(cisa.items[0].versions[0].status, "affected");
    assert.equal(other.publisher, "siemens-SADP");
    assert.equal(other.total, 12);
    assert.equal(other.truncated, true);
    assert.equal(other.items.length, 10);
});

test("wikisource_search queries the right edition and formats results", async (t) => {
    const seen = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        seen.push(url);
        assert.equal(url.hostname, "fr.wikisource.org");
        assert.equal(url.pathname, "/w/api.php");
        assert.equal(url.searchParams.get("action"), "query");
        assert.equal(url.searchParams.get("list"), "search");
        assert.equal(url.searchParams.get("srsearch"), "lune & étoiles");
        assert.equal(url.searchParams.get("srnamespace"), "0");
        assert.equal(url.searchParams.get("srlimit"), "2");
        assert.equal(url.searchParams.get("formatversion"), "2");
        return Response.json({
            query: {
                searchinfo: { totalhits: 42 },
                search: [
                    {
                        title: "La Lune",
                        pageid: 123,
                        snippet: '<span class="searchmatch">Lune</span>',
                        wordcount: 500,
                        size: 4096,
                        timestamp: "2026-01-02T03:04:05Z",
                    },
                    {
                        title: "Les Étoiles",
                        pageid: 124,
                        snippet: "",
                        wordcount: 100,
                        size: 500,
                        timestamp: "2025-05-06T07:08:09Z",
                    },
                ],
            },
        });
    });
    const result = await call(await client(t), "wikisource_search", {
        query: "lune & étoiles",
        language: "fr",
        limit: 2,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const data = value(result);
    assert.equal(data.query, "lune & étoiles");
    assert.equal(data.language, "fr");
    assert.equal(data.total, 42);
    assert.equal(data.results.length, 2);
    assert.deepEqual(data.results[0], {
        pageId: 123,
        title: "La Lune",
        snippet: '<span class="searchmatch">Lune</span>',
        wordCount: 500,
        size: 4096,
        timestamp: "2026-01-02T03:04:05Z",
        url: "https://fr.wikisource.org/wiki/La_Lune",
    });
    assert.equal(
        data.results[1].url,
        "https://fr.wikisource.org/wiki/Les_%C3%89toiles",
    );
    assert.equal(data.results[1].snippet, "");
    assert.equal(seen.length, 1);
});

test("wikisource_page returns plain text, truncates and reports missing pages", async (t) => {
    const titles = [];
    mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, "en.wikisource.org");
        assert.equal(url.pathname, "/w/api.php");
        assert.equal(url.searchParams.get("action"), "query");
        assert.equal(url.searchParams.get("prop"), "extracts");
        assert.equal(url.searchParams.get("explaintext"), "1");
        assert.equal(url.searchParams.get("redirects"), "1");
        const title = url.searchParams.get("titles");
        titles.push(title);
        if (title === "Moon")
            return Response.json({
                query: {
                    pages: [
                        {
                            pageid: 661,
                            title: "Moon",
                            extract: "The Moon is Earth's satellite.",
                        },
                    ],
                },
            });
        if (title === "Long")
            return Response.json({
                query: {
                    pages: [
                        {
                            pageid: 2,
                            title: "Long",
                            extract: "a".repeat(20_001),
                        },
                    ],
                },
            });
        return Response.json({
            query: { pages: [{ missing: true, title: "Nope" }] },
        });
    });
    const c = await client(t);
    const moon = value(await call(c, "wikisource_page", { title: "Moon" }));
    assert.equal(moon.pageId, 661);
    assert.equal(moon.title, "Moon");
    assert.equal(moon.text, "The Moon is Earth's satellite.");
    assert.equal(moon.truncated, false);
    assert.equal(moon.url, "https://en.wikisource.org/wiki/Moon");
    const long = value(await call(c, "wikisource_page", { title: "Long" }));
    assert.equal(long.text.length, 20_000);
    assert.equal(long.truncated, true);
    const missing = await call(c, "wikisource_page", { title: "Nope" });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /Wikisource page not found: Nope/);
    assert.deepEqual(titles, ["Moon", "Long", "Nope"]);
});

test("openfda_drug_label queries brand and generic names and trims long sections", async (t) => {
    const seen = [];
    const longWarnings = `Warnings ${"word ".repeat(400)}`;
    mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        seen.push(url);
        assert.equal(url.hostname, "api.fda.gov");
        assert.equal(url.pathname, "/drug/label.json");
        assert.equal(
            url.searchParams.get("search"),
            'openfda.brand_name:"advil" OR openfda.generic_name:"advil"',
        );
        assert.equal(url.searchParams.get("limit"), "2");
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        assert.match(
            request.headers.get("user-agent"),
            /hello@pollinations\.ai/,
        );
        return Response.json({
            meta: { results: { total: 41 } },
            results: [
                {
                    id: "label-1",
                    set_id: "set-1",
                    openfda: {
                        brand_name: ["Advil"],
                        generic_name: ["IBUPROFEN", "Ibuprofen", "IBUPROFEN"],
                        manufacturer_name: ["Haleon"],
                        product_type: ["HUMAN OTC DRUG"],
                        route: ["ORAL"],
                    },
                    purpose: ["Pain   reliever"],
                    indications_and_usage: [
                        "Temporarily relieves minor aches and pains.",
                    ],
                    dosage_and_administration: ["Take 1 tablet every 6 hours."],
                    warnings: [longWarnings],
                },
            ],
        });
    });
    const c = await client(t);
    const result = await call(c, "openfda_drug_label", {
        name: " advil ",
        limit: 2,
    });
    assert.notEqual(result.isError, true);
    const body = value(result);
    assert.equal(body.query, "advil");
    assert.equal(body.total, 41);
    assert.equal(body.results.length, 1);
    const label = body.results[0];
    assert.equal(label.id, "label-1");
    assert.equal(label.setId, "set-1");
    assert.deepEqual(label.brandNames, ["Advil"]);
    assert.deepEqual(label.genericNames, ["IBUPROFEN", "Ibuprofen"]);
    assert.deepEqual(label.manufacturers, ["Haleon"]);
    assert.deepEqual(label.productTypes, ["HUMAN OTC DRUG"]);
    assert.deepEqual(label.routes, ["ORAL"]);
    assert.equal(label.purpose, "Pain reliever");
    assert.equal(
        label.indicationsAndUsage,
        "Temporarily relieves minor aches and pains.",
    );
    assert.equal(label.dosageAndAdministration, "Take 1 tablet every 6 hours.");
    assert.ok(label.warnings.startsWith("Warnings word word"));
    assert.ok(label.warnings.endsWith("..."));
    assert.ok(label.warnings.length <= 1203);
    assert.equal(seen.length, 1);
});

test("openfda_drug_label maps missing and malformed responses to clear errors", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(
                '{"error":{"code":"NOT_FOUND","message":"No matches found!"}}',
                { status: 404 },
            ),
    );
    const c = await client(t);
    const missing = await call(c, "openfda_drug_label", {
        name: "notadrug",
    });
    assert.equal(missing.isError, true);
    assert.match(
        missing.content[0].text,
        /No FDA drug label matched "notadrug"/,
    );
    stub.mock.mockImplementation(async () => Response.json({ meta: {} }));
    const malformed = await call(c, "openfda_drug_label", {
        name: "advil",
    });
    assert.equal(malformed.isError, true);
    assert.match(malformed.content[0].text, /unexpected response/);
});

test("openfda_drug_label rejects unsafe names and bad limits without I/O", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", () =>
        assert.fail("Unexpected upstream call"),
    );
    const c = await client(t);
    for (const args of [
        { name: 'advil" OR warnings:x' },
        { name: "advil\\x" },
        { name: "advil\nx" },
        { name: "" },
        { name: "advil", limit: 0 },
        { name: "advil", limit: 6 },
    ]) {
        const result = await call(c, "openfda_drug_label", args);
        assert.equal(result.isError, true, JSON.stringify(args));
    }
    assert.equal(stub.mock.callCount(), 0);
});
