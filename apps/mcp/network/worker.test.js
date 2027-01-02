import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { inspect } from "./tools/cidr.js";
import { lookup, readText } from "./tools/dns.js";
import { inspectEmailDomain } from "./tools/email.js";
import { probe, publicUrl } from "./tools/http.js";
import { reverseName } from "./tools/reverse-dns.js";
import { subnetOps } from "./tools/subnet.js";
import worker from "./worker.js";

async function clientFor(t, modern = false) {
    const client = new Client(
        { name: "network-tests", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(
            new URL("https://network.internal/"),
            {
                requestInit: {
                    headers: {
                        Authorization: "Bearer test-not-a-real-key",
                        Cookie: "test=not-a-real-cookie",
                    },
                },
                fetch: (input, init) =>
                    worker.fetch(
                        input instanceof Request
                            ? input
                            : new Request(input, init),
                    ),
            },
        ),
    );
    t.after(() => client.close());
    return client;
}
test("private Worker and public-internet routing", () => {
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url)),
    );
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
    assert.ok(
        config.compatibility_flags.includes("global_fetch_strictly_public"),
    );
});
for (const modern of [false, true])
    test(`real stateless MCP protocol: ${modern ? "modern" : "legacy"}`, async (t) => {
        const client = await clientFor(t, modern);
        assert.equal(client.getProtocolEra(), modern ? "modern" : "legacy");
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((x) => x.name).sort(), [
            "asn_whois",
            "dns_lookup",
            "dns_propagation",
            "domain_whois",
            "email_domain_check",
            "http_probe",
            "inspect_cidr",
            "inspect_mac",
            "ip_whois",
            "reverse_dns",
            "subnet_ops",
            "tor_relays",
        ]);
        // Only the network tools reach the open world; the inspectors are local.
        assert.deepEqual(
            tools
                .filter((x) => x.annotations.openWorldHint !== false)
                .map((x) => x.name)
                .sort(),
            [
                "asn_whois",
                "dns_lookup",
                "dns_propagation",
                "domain_whois",
                "email_domain_check",
                "http_probe",
                "ip_whois",
                "reverse_dns",
                "tor_relays",
            ],
        );
        const response = await client.callTool({
            name: "inspect_cidr",
            arguments: {
                cidr: "192.168.1.255/24",
                addresses: ["192.168.1.0", "192.168.2.0", "::1", "invalid"],
            },
        });
        assert.notEqual(response.isError, true);
        const result = JSON.parse(response.content[0].text);
        assert.equal(result.network, "192.168.1.0");
        assert.equal(result.address_count, "256");
        assert.deepEqual(
            result.checks.map((x) => x.contained),
            [true, false, false, false],
        );
    });
test("dns_propagation compares the three resolvers and normalizes answers", async (t) => {
    const seen = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        seen.push(url.hostname);
        assert.equal(url.searchParams.get("name"), "example.com");
        assert.equal(url.searchParams.get("type"), "A");
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("cookie"), null);
        assert.equal(request.redirect, "manual");
        assert.match(request.headers.get("user-agent"), /Pollinations-Network/);
        if (url.hostname === "cloudflare-dns.com") {
            assert.equal(url.pathname, "/dns-query");
            assert.equal(request.headers.get("accept"), "application/dns-json");
            return Response.json({
                Status: 0,
                TC: false,
                Answer: [
                    {
                        name: "example.com.",
                        type: 1,
                        TTL: 300,
                        data: "93.184.216.34",
                    },
                ],
            });
        }
        if (url.hostname === "dns.google") {
            assert.equal(url.pathname, "/resolve");
            assert.equal(request.headers.get("accept"), "application/json");
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        name: "example.com.",
                        type: 1,
                        TTL: 120,
                        data: "93.184.216.34",
                    },
                ],
            });
        }
        assert.equal(url.hostname, "dns.adguard-dns.com");
        assert.equal(url.pathname, "/resolve");
        return Response.json({
            Status: 0,
            Answer: [
                {
                    name: "example.com.",
                    type: 1,
                    TTL: 60,
                    data: "93.184.216.34",
                },
            ],
        });
    });
    const client = await clientFor(t);
    const response = await client.callTool({
        name: "dns_propagation",
        arguments: { name: "example.com" },
    });
    assert.notEqual(response.isError, true, JSON.stringify(response));
    const result = JSON.parse(response.content[0].text);
    assert.equal(result.name, "example.com");
    assert.equal(result.type, "A");
    assert.equal(result.consistent, true);
    assert.equal(result.responders, 3);
    assert.deepEqual(
        result.resolvers.map((resolver) => resolver.provider),
        ["cloudflare", "google", "adguard"],
    );
    assert.deepEqual(result.resolvers[0].dnsStatus, {
        code: 0,
        name: "NOERROR",
    });
    assert.deepEqual(result.resolvers[0].answers, [
        {
            name: "example.com.",
            type: 1,
            ttl: 300,
            data: "93.184.216.34",
        },
    ]);
    assert.deepEqual(seen.sort(), [
        "cloudflare-dns.com",
        "dns.adguard-dns.com",
        "dns.google",
    ]);
});

test("dns_propagation reports disagreements, resolver errors and rejects bad input", async (t) => {
    let mode = "mixed";
    const stub = t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (mode === "none")
            return new Response("rate limited", { status: 429 });
        if (url.hostname === "cloudflare-dns.com")
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        name: "example.com.",
                        type: 1,
                        TTL: 300,
                        data: "1.1.1.1",
                    },
                ],
            });
        if (url.hostname === "dns.google")
            return new Response("rate limited", { status: 429 });
        return Response.json({
            Status: 0,
            Answer: [
                {
                    name: "example.com.",
                    type: 1,
                    TTL: 300,
                    data: "2.2.2.2",
                },
            ],
        });
    });
    const client = await clientFor(t);
    const mixed = await client.callTool({
        name: "dns_propagation",
        arguments: { name: "example.com", type: "A" },
    });
    assert.notEqual(mixed.isError, true, JSON.stringify(mixed));
    const body = JSON.parse(mixed.content[0].text);
    assert.equal(body.consistent, false);
    assert.equal(body.responders, 2);
    assert.equal(body.resolvers[1].status, "error");
    assert.match(body.resolvers[1].error, /HTTP 429/);

    const callsBefore = stub.mock.callCount();
    for (const args of [
        { name: "bad name" },
        { name: "example.com", type: "BAD TYPE" },
        { name: "example.com", type: 65536 },
        { name: "" },
    ]) {
        const rejected = await client.callTool({
            name: "dns_propagation",
            arguments: args,
        });
        assert.equal(rejected.isError, true, JSON.stringify(args));
    }
    assert.equal(stub.mock.callCount(), callsBefore);

    mode = "none";
    const failed = await client.callTool({
        name: "dns_propagation",
        arguments: { name: "example.com" },
    });
    assert.equal(failed.isError, true);
    assert.match(
        failed.content[0].text,
        /No DNS resolver answered successfully/,
    );
    assert.match(failed.content[0].text, /cloudflare: HTTP 429/);
});

test("reverse DNS builds correct IPv4 and IPv6 PTR names", () => {
    assert.equal(reverseName("8.8.4.4"), "4.4.8.8.in-addr.arpa");
    assert.equal(
        reverseName("2001:db8::1"),
        "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa",
    );
    assert.equal(
        reverseName("2001:db8:0:1::1234"),
        "4.3.2.1.0.0.0.0.0.0.0.0.0.0.0.0.1.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa",
    );
    for (const ip of ["010.0.0.1", "fe80::1%eth0", "not-an-ip"])
        assert.throws(() => reverseName(ip), /IPv4 or zone-free IPv6/);
});

test("CIDR preserves IPv6 precision and prefix extremes", () => {
    assert.equal(
        inspect("::/0", []).address_count,
        "340282366920938463463374607431768211456",
    );
    assert.equal(inspect("::1/128", []).last_address, "::1");
    assert.equal(inspect("2001:db8::abcd/64", []).broadcast, null);
    assert.equal(inspect("0.0.0.0/0", []).last_address, "255.255.255.255");
    assert.equal(inspect("10.0.0.1/31", []).address_count, "2");
    assert.equal(inspect("10.0.0.1/32", []).network, "10.0.0.1");
    // An out-of-range prefix is a tool error, not ipaddr's internal message.
    assert.throws(() => inspect("10.0.0.1/33", []), /IPv4 prefix must be 0-32/);
    assert.throws(() => inspect("::/129", []), /IPv6 prefix must be 0-128/);
    assert.throws(() => inspect("hello", []));
});
test("IPv4-compatible IPv6 keeps its own subnet and PTR name", () => {
    const result = inspect("::192.0.2.1/96", [
        "::192.0.2.1",
        "::ffff:192.0.2.1",
    ]);
    assert.equal(result.cidr, "::/96");
    assert.equal(result.network, "::");
    assert.equal(result.last_address, "::ffff:ffff");
    assert.deepEqual(
        result.checks.map((check) => check.normalized),
        ["::c000:201", "::ffff:c000:201"],
    );
    assert.deepEqual(
        result.checks.map((check) => check.contained),
        [true, false],
    );
    assert.equal(
        subnetOps({
            operation: "contains",
            cidr: "::/96",
            target: "::192.0.2.1",
        }).contained,
        true,
    );
    assert.deepEqual(
        subnetOps({ operation: "summarize", cidrs: ["::192.0.2.0/120"] }).cidrs,
        ["::c000:200/120"],
    );
    assert.equal(
        reverseName("::192.0.2.1"),
        "1.0.2.0.0.0.0.c.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa",
    );
});
test("public URL validation handles normalized IPs, credentials, protocols and ports", () => {
    for (const url of [
        "http://localhost",
        "http://localhost./",
        "http://a.localhost/",
        "http://127.1/",
        "http://2130706433",
        "http://0x7f000001",
        "http://[::1]",
        "http://[::ffff:127.0.0.1]",
        "http://169.254.169.254",
        "https://admin:password@example.com",
        "file:///etc/passwd",
        "ftp://example.com",
        "https://example.com:8080",
        "http://metadata.internal",
        "http://singlehost",
        "http://example.local/",
        "http://foo.example",
        "http://foo.onion",
        "http://router.home.arpa",
        "http://1.0.0.127.in-addr.arpa",
        "http://foo.alt",
        "http://example.alt/",
    ])
        assert.throws(() => publicUrl(url), url);
    assert.equal(
        publicUrl("https://example.com.:443/a#foo").href,
        "https://example.com/a",
    );
});
test("CIDR rejects ambiguous IPv4 notation and scoped IPv6", () => {
    for (const cidr of [
        "010.1.2.3/24",
        "127.1/8",
        "0x7f000001/8",
        "fe80::1%eth0/64",
        "::ffff:010.1.2.3/128",
        "10.0.0.1/08",
    ])
        assert.throws(() => inspect(cidr, []), cidr);
    assert.equal(inspect("10.0.0.0/8", ["010.1.2.3"]).checks[0].valid, false);
    assert.equal(inspect("::ffff:10.0.0.1/128", []).network, "::ffff:a00:1");
});
test("bounded response reader cancels chunked bodies and preserves UTF-8", async () => {
    assert.deepEqual(await readText(new Response("abcd"), 4), {
        text: "abcd",
        truncated: false,
    });
    assert.deepEqual(await readText(new Response("abcde"), 4), {
        text: "abcd",
        truncated: true,
    });
    assert.deepEqual(await readText(new Response("Café"), 5), {
        text: "Café",
        truncated: false,
    });
    let cancelled = false;
    const stream = new ReadableStream({
        start(c) {
            c.enqueue(new Uint8Array(100000));
        },
        cancel() {
            cancelled = true;
        },
    });
    assert.equal((await readText(new Response(stream), 16)).truncated, true);
    assert.ok(cancelled);
});
test("redirect URLs keep the input size limit", () => {
    assert.throws(
        () => publicUrl(`https://example.com/${"x".repeat(2048)}`),
        /2048/,
    );
});
test("reverse_dns requests PTR records and returns DNS TTLs without credentials", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(url.origin, "https://cloudflare-dns.com");
        assert.equal(url.searchParams.get("name"), "4.4.8.8.in-addr.arpa");
        assert.equal(url.searchParams.get("type"), "PTR");
        assert.deepEqual(init.headers, { Accept: "application/dns-json" });
        return Response.json({
            Status: 0,
            Answer: [
                {
                    name: "4.4.8.8.in-addr.arpa",
                    type: 12,
                    TTL: 300,
                    data: "dns.google.",
                },
                {
                    name: "4.4.8.8.in-addr.arpa",
                    type: 1,
                    TTL: 300,
                    data: "192.0.2.1",
                },
            ],
        });
    });
    const client = await clientFor(t);
    const response = await client.callTool({
        name: "reverse_dns",
        arguments: { ip: "8.8.4.4" },
    });
    assert.notEqual(response.isError, true, JSON.stringify(response));
    assert.deepEqual(JSON.parse(response.content[0].text), {
        ip: "8.8.4.4",
        query: "4.4.8.8.in-addr.arpa",
        status: 0,
        ptr_records: [{ hostname: "dns.google.", ttl: 300 }],
    });
    assert.equal(stub.mock.callCount(), 1);
});

test("DNS preserves NXDOMAIN and rejects HTTP/oversized responses", async (t) => {
    const expected = {
        Status: 3,
        Authority: [{ name: "invalid.", type: 6, data: "soa" }],
    };
    const stub = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(url.origin, "https://cloudflare-dns.com");
        assert.equal(init.headers.Accept, "application/dns-json");
        assert.equal(url.searchParams.get("type"), "TXT");
        assert.equal(init.redirect, "manual");
        return Response.json(expected);
    });
    assert.deepEqual(await lookup("_dmarc.example.invalid", "txt"), expected);
    stub.mock.mockImplementation(
        async () => new Response("rate limited", { status: 429 }),
    );
    await assert.rejects(lookup("example.com", "A"), /HTTP 429/);
    stub.mock.mockImplementation(
        () =>
            new Response(null, {
                status: 302,
                headers: { location: "https://elsewhere.example" },
            }),
    );
    await assert.rejects(lookup("example.com", "A"), /HTTP 302/);
    stub.mock.mockImplementation(async () => new Response("x".repeat(65537)));
    await assert.rejects(lookup("example.com", "A"), /64 KiB/);
});
function publicDns(url) {
    return Response.json({
        Status: 0,
        Answer:
            url.searchParams.get("type") === "A"
                ? [{ type: 1, data: "93.184.216.34" }]
                : [],
    });
}
test("DNS accepts numeric record types without forwarding credentials", async (t) => {
    t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(url.searchParams.get("type"), "257");
        assert.deepEqual(init.headers, { Accept: "application/dns-json" });
        return Response.json({ Status: 0, Answer: [] });
    });
    const client = await clientFor(t);
    assert.notEqual(
        (
            await client.callTool({
                name: "dns_lookup",
                arguments: { name: "example.com", type: 257 },
            })
        ).isError,
        true,
    );
});
test("HTTP redirect chain strips caller credentials and bounds text", async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
        if (url.hostname === "cloudflare-dns.com") return publicDns(url);
        calls.push([url.href, init]);
        assert.equal(init.headers.Authorization, undefined);
        assert.equal(init.headers.Cookie, undefined);
        assert.equal(init.redirect, "manual");
        if (url.pathname === "/start")
            return new Response(null, {
                status: 302,
                headers: { location: "/final" },
            });
        return new Response("x".repeat(9000), {
            status: 404,
            headers: { "content-type": "text/plain", "set-cookie": "fresh=1" },
        });
    });
    const client = await clientFor(t);
    const result = await client.callTool({
        name: "http_probe",
        arguments: { url: "https://example.com/start" },
    });
    assert.notEqual(result.isError, true);
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.status, 404);
    assert.equal(data.redirects.length, 1);
    assert.equal(data.preview.text.length, 4096);
    assert.ok(data.preview.truncated);
    assert.deepEqual(data.headers["set-cookie"], ["fresh=1"]);
    assert.equal(calls.length, 2);
});
test("HTTP rejects unsafe redirects without fetching the redirect target or doing DNS preflights", async (t) => {
    let targets = 0;
    t.mock.method(globalThis, "fetch", async (url) => {
        assert.equal(url.hostname, "example.com");
        targets++;
        return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1" },
        });
    });
    await assert.rejects(probe("https://example.com", "GET"), /public HTTP/);
    assert.equal(targets, 1);
});

test("RDAP follows registry redirects, normalizes domain and network records, and caches successful lookups", async (t) => {
    let requests = 0;
    let lastUrl;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        requests++;
        lastUrl = input;
        const url = new URL(input);
        assert.equal(url.hostname, "rdap.org");
        assert.equal(init.redirect, "follow");
        assert.equal(new Headers(init.headers).get("authorization"), null);
        assert.equal(new Headers(init.headers).get("cookie"), null);
        assert.ok(init.signal instanceof AbortSignal);
        const roles = url.pathname.startsWith("/domain/")
            ? ["registrar"]
            : ["registrant"];
        return Response.json({
            ldhName: "EXAMPLE.ORG",
            handle: "fixture-handle",
            name: "EXAMPLE-AS",
            startAutnum: 15169,
            endAutnum: 15169,
            startAddress: "192.0.2.0",
            endAddress: "192.0.2.255",
            ipVersion: "v4",
            entities: [
                {
                    roles,
                    vcardArray: [
                        "vcard",
                        [["fn", {}, "text", "Example Registry"]],
                    ],
                },
            ],
            nameservers: [{ ldhName: "NS1.EXAMPLE.ORG" }],
            events: [
                {
                    eventAction: "registration",
                    eventDate: "2000-01-01T00:00:00Z",
                },
            ],
        });
    });
    const c = await clientFor(t);
    const read = async (name, args) => {
        const result = await c.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
    };
    const domain = await read("domain_whois", { domain: "Example.ORG." });
    assert.equal(domain.domain, "example.org");
    assert.equal(domain.registrar, "Example Registry");
    assert.deepEqual(domain.nameservers, ["ns1.example.org"]);
    assert.equal(domain.events.registration, "2000-01-01T00:00:00Z");
    await read("domain_whois", { domain: "example.org" });
    assert.equal(requests, 1);
    const ip = await read("ip_whois", { ip: "192.0.2.1" });
    assert.equal(ip.organization, "Example Registry");
    assert.equal(ip.country, null);
    assert.equal(ip.endAddress, "192.0.2.255");
    const asn = await read("asn_whois", { asn: "AS15169" });
    assert.equal(asn.asn, 15169);
    assert.equal(asn.organization, "Example Registry");
    assert.equal(asn.startAutnum, 15169);
    assert.equal(asn.endAutnum, 15169);
    await read("asn_whois", { asn: 15169 });
    assert.equal(requests, 3);
    // rdap.org answers 400 when the colons are percent-encoded.
    await read("ip_whois", { ip: "2001:db8::1" });
    assert.equal(lastUrl, "https://rdap.org/ip/2001:db8::1");
});

test("RDAP prefers the registrant organization over a maintainer handle", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            handle: "AS3320",
            name: "DTAG",
            entities: [
                {
                    roles: ["registrant"],
                    vcardArray: [
                        "vcard",
                        [
                            ["fn", {}, "text", "DTAG-RR"],
                            ["kind", {}, "text", "individual"],
                        ],
                    ],
                },
                {
                    roles: ["registrant"],
                    vcardArray: [
                        "vcard",
                        [
                            ["fn", {}, "text", "Deutsche Telekom AG"],
                            ["kind", {}, "text", "org"],
                        ],
                    ],
                },
            ],
        }),
    );
    const c = await clientFor(t);
    const result = await c.callTool({
        name: "asn_whois",
        arguments: { asn: 3320 },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(
        JSON.parse(result.content[0].text).organization,
        "Deutsche Telekom AG",
    );
});

test("RDAP rejects invalid inputs before I/O and exposes upstream rate limits without retrying", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(null, {
                status: 429,
                headers: { "retry-after": "60" },
            }),
    );
    const c = await clientFor(t);
    for (const [name, args] of [
        ["domain_whois", { domain: "https://example.com/path" }],
        ["ip_whois", { ip: "010.0.0.1" }],
        ["ip_whois", { ip: "fe80::1%en0" }],
        ["asn_whois", { asn: "AS0" }],
        ["asn_whois", { asn: "AS4294967296" }],
    ]) {
        assert.equal(
            (await c.callTool({ name, arguments: args })).isError,
            true,
        );
    }
    assert.equal(stub.mock.callCount(), 0);
    const result = await c.callTool({
        name: "domain_whois",
        arguments: { domain: "limited.example.org" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /429.*60/);
    assert.equal(stub.mock.callCount(), 1);
});
test("HTTP stops redirect loops and never reads HEAD or binary bodies", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", async (url) =>
        url.hostname === "cloudflare-dns.com"
            ? publicDns(url)
            : new Response(null, {
                  status: 301,
                  headers: { location: "/loop" },
              }),
    );
    await assert.rejects(probe("https://example.com", "GET"), /five redirects/);
    stub.mock.mockImplementation(async (url) =>
        url.hostname === "cloudflare-dns.com"
            ? publicDns(url)
            : new Response("body", {
                  headers: { "content-type": "image/png" },
              }),
    );
    assert.equal((await probe("https://example.com", "GET")).preview, null);
    assert.equal((await probe("https://example.com", "HEAD")).preview, null);
});
test("HTTP previews SVG and JSON Lines text responses", async (t) => {
    t.mock.method(globalThis, "fetch", async (url) => {
        if (url.pathname === "/icon.svg")
            return new Response("<svg></svg>", {
                headers: { "content-type": "IMAGE/SVG+XML; charset=utf-8" },
            });
        return new Response('{"ok":true}', {
            headers: { "content-type": "application/x-ndjson" },
        });
    });
    const svg = await probe("https://example.com/icon.svg", "GET");
    assert.equal(svg.preview.truncated, false);
    assert.equal(svg.preview.text, "<svg></svg>");
    const lines = await probe("https://example.com/events", "GET");
    assert.match(lines.preview.text, /"ok":true/);
});
test("HTTP previews YAML and form-encoded text responses", async (t) => {
    t.mock.method(globalThis, "fetch", async (url) =>
        url.pathname === "/form"
            ? new Response("a=1&b=2", {
                  headers: {
                      "content-type": "application/x-www-form-urlencoded",
                  },
              })
            : new Response("apiVersion: v1\n", {
                  headers: {
                      "content-type": "application/yaml; charset=utf-8",
                  },
              }),
    );
    const yaml = await probe("https://example.com/config", "GET");
    assert.equal(yaml.preview.text, "apiVersion: v1\n");
    const form = await probe("https://example.com/form", "GET");
    assert.equal(form.preview.text, "a=1&b=2");
});
test("tool schemas reject oversized inputs before I/O", async (t) => {
    const client = await clientFor(t);
    for (const [name, args] of [
        ["dns_lookup", { name: "a".repeat(255) }],
        ["dns_lookup", { name: "example.com", type: "65536" }],
        ["reverse_dns", { ip: "010.0.0.1" }],
        ["http_probe", { url: "https://example.com", method: "POST" }],
        ["inspect_cidr", { cidr: "::/0", addresses: Array(21).fill("::1") }],
    ]) {
        assert.equal(
            (await client.callTool({ name, arguments: args })).isError,
            true,
        );
    }
});
test("inspect_mac parses and normalizes MAC addresses across formats", async (t) => {
    const client = await clientFor(t);
    const unicast = await client.callTool({
        name: "inspect_mac",
        arguments: { address: "00:1A:2B:3C:4D:5E" },
    });
    const uResult = JSON.parse(unicast.content[0].text);
    assert.equal(uResult.valid, true);
    assert.equal(uResult.formats.colon, "00:1a:2b:3c:4d:5e");
    assert.equal(uResult.formats.hyphen, "00-1a-2b-3c-4d-5e");
    assert.equal(uResult.formats.cisco_dot, "001a.2b3c.4d5e");
    assert.equal(uResult.properties.is_unicast, true);
    assert.equal(uResult.properties.is_multicast, false);
    assert.equal(uResult.properties.is_universally_administered, true);

    const multicast = await client.callTool({
        name: "inspect_mac",
        arguments: { address: "01-80-c2-00-00-00" },
    });
    const mResult = JSON.parse(multicast.content[0].text);
    assert.equal(mResult.properties.is_multicast, true);
    assert.equal(mResult.properties.is_unicast, false);

    const broadcast = await client.callTool({
        name: "inspect_mac",
        arguments: { address: "ffff.ffff.ffff" },
    });
    const bResult = JSON.parse(broadcast.content[0].text);
    assert.equal(bResult.properties.is_broadcast, true);
});

test("email domain check reads MX, SPF and DMARC records", async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        calls.push([
            url.searchParams.get("name"),
            url.searchParams.get("type"),
        ]);
        assert.equal(url.hostname, "cloudflare-dns.com");
        assert.deepEqual(init.headers, { Accept: "application/dns-json" });
        const name = url.searchParams.get("name");
        const type = url.searchParams.get("type");
        if (type === "MX")
            return Response.json({
                Status: 0,
                Answer: [
                    { type: 15, data: "20 mx2.example.com." },
                    { type: 15, data: "10 mx1.example.com." },
                ],
            });
        if (name.startsWith("_dmarc."))
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        type: 16,
                        data: '"v=DMARC1; p=reject; rua=mailto:reports@example.com"',
                    },
                ],
            });
        return Response.json({
            Status: 0,
            Answer: [
                {
                    type: 16,
                    data: '"v=spf1 include:_spf.example.com " "-all"',
                },
                { type: 16, data: '"google-site-verification=abc123"' },
            ],
        });
    });

    const result = await inspectEmailDomain("Example.COM.");
    assert.equal(result.domain, "example.com");
    assert.deepEqual(result.mx.records, [
        { priority: 10, exchange: "mx1.example.com" },
        { priority: 20, exchange: "mx2.example.com" },
    ]);
    assert.equal(result.spf.status, "present");
    assert.deepEqual(result.spf.records, [
        "v=spf1 include:_spf.example.com -all",
    ]);
    assert.deepEqual(result.spf.terms, [
        { term: "include:_spf.example.com", qualifier: "+", dns_lookup: true },
        { term: "all", qualifier: "-", dns_lookup: false },
    ]);
    assert.equal(result.spf.top_level_dns_lookups, 1);
    assert.equal(result.dmarc.status, "valid");
    assert.equal(result.dmarc.policy, "reject");
    assert.deepEqual(result.dmarc.rua, ["mailto:reports@example.com"]);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(calls.sort(), [
        ["_dmarc.example.com", "TXT"],
        ["example.com", "MX"],
        ["example.com", "TXT"],
    ]);
});

test("email domain check reports absent and duplicate records without guessing", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const name = url.searchParams.get("name");
        const type = url.searchParams.get("type");
        if (type === "MX") return Response.json({ Status: 0, Answer: [] });
        if (name.startsWith("_dmarc."))
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        type: 16,
                        data: '"v=DMARC1; rua=mailto:reports@example.com"',
                    },
                ],
            });
        return Response.json({
            Status: 0,
            Answer: [
                { type: 16, data: '"v=spf1 -all"' },
                { type: 16, data: '"v=spf1 ~all"' },
            ],
        });
    });

    const result = await inspectEmailDomain("example.com");
    assert.equal(result.mx.records.length, 0);
    assert.equal(result.spf.status, "multiple");
    assert.deepEqual(result.spf.terms, []);
    assert.equal(result.spf.top_level_dns_lookups, null);
    assert.equal(result.dmarc.status, "invalid");
    assert.ok(
        result.findings.some((item) => item.code === "no_explicit_mx_records"),
    );
    assert.ok(
        result.findings.some((item) => item.code === "multiple_spf_records"),
    );
    assert.ok(
        result.findings.some((item) => item.code === "invalid_dmarc_record"),
    );
});

test("email domain check treats a repeated DMARC tag as an invalid record", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const name = url.searchParams.get("name");
        const type = url.searchParams.get("type");
        if (type === "MX")
            return Response.json({
                Status: 0,
                Answer: [{ type: 15, data: "10 mail.example.com." }],
            });
        if (name.startsWith("_dmarc."))
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        type: 16,
                        data: '"v=DMARC1; p=reject; P=none"',
                    },
                ],
            });
        return Response.json({
            Status: 0,
            Answer: [{ type: 16, data: '"v=spf1 -all"' }],
        });
    });

    const result = await inspectEmailDomain("example.com");
    assert.equal(result.dmarc.status, "invalid");
    assert.equal(result.dmarc.policy, "reject");
    assert.ok(
        result.findings.some((item) => item.code === "invalid_dmarc_record"),
    );
});

test("email domain check accepts whitespace around the DMARC version tag separator", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const name = url.searchParams.get("name");
        const type = url.searchParams.get("type");
        if (type === "MX")
            return Response.json({
                Status: 0,
                Answer: [{ type: 15, data: "10 mail.example.com." }],
            });
        if (name.startsWith("_dmarc."))
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        type: 16,
                        data: '"v = DMARC1; p = reject; rua = mailto:reports@example.com"',
                    },
                ],
            });
        return Response.json({
            Status: 0,
            Answer: [{ type: 16, data: '"v=spf1 -all"' }],
        });
    });

    const result = await inspectEmailDomain("example.com");
    assert.equal(result.dmarc.status, "valid");
    assert.equal(result.dmarc.policy, "reject");
    assert.deepEqual(result.dmarc.rua, ["mailto:reports@example.com"]);
    assert.deepEqual(result.findings, []);
});

test("email domain check preserves DNS lookup failures and rejects URL input", async (t) => {
    const stub = t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        const name = url.searchParams.get("name");
        const type = url.searchParams.get("type");
        if (type === "MX")
            return new Response("temporary failure", { status: 503 });
        if (name.startsWith("_dmarc."))
            return Response.json({ Status: 2, Answer: [] });
        return Response.json({
            Status: 0,
            Answer: [{ type: 16, data: '"v=spf1 -all"' }],
        });
    });

    await assert.rejects(
        inspectEmailDomain("https://example.com/path"),
        /plain ASCII\/punycode domain name/,
    );
    assert.equal(stub.mock.callCount(), 0);

    const result = await inspectEmailDomain("example.com");
    assert.equal(result.mx.dns.status, "UNKNOWN");
    assert.match(result.mx.dns.error, /HTTP 503/);
    assert.equal(result.spf.status, "present");
    assert.equal(result.dmarc.status, "lookup_failed");
    assert.ok(result.findings.some((item) => item.code === "mx_lookup_failed"));
    assert.ok(
        result.findings.some((item) => item.code === "dmarc_lookup_failed"),
    );
});

test("email domain check distinguishes an NXDOMAIN domain from missing mail records", async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ Status: 3, Answer: [] }),
    );
    const result = await inspectEmailDomain("does-not-exist.example");
    assert.equal(result.mx.dns.status, "NXDOMAIN");
    assert.equal(result.spf.status, "domain_not_found");
    assert.equal(result.dmarc.status, "domain_not_found");
    assert.deepEqual(
        result.findings.map((item) => item.code),
        ["domain_not_found"],
    );
});

test("email domain check counts the SPF record's own lookup terms", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        const url = new URL(input);
        if (
            url.searchParams.get("name") === "example.com" &&
            url.searchParams.get("type") === "TXT"
        )
            return Response.json({
                Status: 0,
                Answer: [
                    {
                        type: 16,
                        data: '"v=spf1 ip4:198.51.100.0/24 a ~mx:mail.example.net a=unknown.example redirect=_spf.example.net"',
                    },
                ],
            });
        return Response.json({ Status: 0, Answer: [] });
    });
    const result = await inspectEmailDomain("example.com");
    assert.deepEqual(result.spf.terms, [
        { term: "ip4:198.51.100.0/24", qualifier: "+", dns_lookup: false },
        { term: "a", qualifier: "+", dns_lookup: true },
        { term: "mx:mail.example.net", qualifier: "~", dns_lookup: true },
        // Unknown modifiers are ignored by SPF, even when named like a mechanism.
        { term: "a=unknown.example", qualifier: null, dns_lookup: false },
        {
            term: "redirect=_spf.example.net",
            qualifier: null,
            dns_lookup: true,
        },
    ]);
    assert.equal(result.spf.top_level_dns_lookups, 3);
});

test("subnet_ops contains and overlaps work for IPv4 and IPv6 and reject mixed families", () => {
    assert.deepEqual(
        subnetOps({
            operation: "contains",
            cidr: "10.0.0.5/8",
            target: "10.1.2.3",
        }),
        {
            operation: "contains",
            cidr: "10.0.0.0/8",
            target: "10.1.2.3",
            contained: true,
        },
    );
    assert.equal(
        subnetOps({
            operation: "contains",
            cidr: "10.0.0.0/16",
            target: "10.0.1.0/24",
        }).contained,
        true,
    );
    assert.equal(
        subnetOps({
            operation: "contains",
            cidr: "10.0.1.0/24",
            target: "10.0.0.0/16",
        }).contained,
        false,
    );
    assert.equal(
        subnetOps({
            operation: "contains",
            cidr: "2001:db8::/32",
            target: "2001:db8:abcd::1",
        }).contained,
        true,
    );
    assert.equal(
        subnetOps({
            operation: "contains",
            cidr: "2001:db8::/32",
            target: "2001:db8:1::/48",
        }).contained,
        true,
    );
    assert.equal(
        subnetOps({
            operation: "contains",
            cidr: "2001:db8:1::/48",
            target: "2001:db8:2::/48",
        }).contained,
        false,
    );

    assert.deepEqual(
        subnetOps({
            operation: "overlaps",
            cidr: "192.168.0.0/23",
            target: "192.168.1.128/25",
        }),
        {
            operation: "overlaps",
            cidr: "192.168.0.0/23",
            target: "192.168.1.128/25",
            overlaps: true,
        },
    );
    assert.equal(
        subnetOps({
            operation: "overlaps",
            cidr: "192.168.0.0/24",
            target: "192.168.1.0/24",
        }).overlaps,
        false,
    );
    assert.equal(
        subnetOps({
            operation: "overlaps",
            cidr: "2001:db8::/32",
            target: "2001:db8:ffff::/48",
        }).overlaps,
        true,
    );
    assert.equal(
        subnetOps({
            operation: "overlaps",
            cidr: "2001:db8::/33",
            target: "2001:db8:8000::/33",
        }).overlaps,
        false,
    );

    assert.throws(
        () =>
            subnetOps({
                operation: "contains",
                cidr: "10.0.0.0/8",
                target: "2001:db8::1",
            }),
        /Mixed IPv4 and IPv6/,
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "overlaps",
                cidr: "2001:db8::/32",
                target: "10.0.0.0/8",
            }),
        /Mixed IPv4 and IPv6/,
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "overlaps",
                cidr: "10.0.0.0/8",
                target: "10.0.0.1",
            }),
        /Invalid CIDR/,
    );
});

test("subnet_ops split handles IPv4/IPv6 and enforces the 256-subnet cap", () => {
    assert.deepEqual(
        subnetOps({
            operation: "split",
            cidr: "192.168.0.5/24",
            new_prefix: 26,
        }),
        {
            operation: "split",
            cidr: "192.168.0.0/24",
            newPrefix: 26,
            count: 4,
            subnets: [
                "192.168.0.0/26",
                "192.168.0.64/26",
                "192.168.0.128/26",
                "192.168.0.192/26",
            ],
        },
    );
    assert.deepEqual(
        subnetOps({
            operation: "split",
            cidr: "2001:db8::/32",
            new_prefix: 34,
        }),
        {
            operation: "split",
            cidr: "2001:db8::/32",
            newPrefix: 34,
            count: 4,
            subnets: [
                "2001:db8::/34",
                "2001:db8:4000::/34",
                "2001:db8:8000::/34",
                "2001:db8:c000::/34",
            ],
        },
    );
    const maxSplit = subnetOps({
        operation: "split",
        cidr: "10.0.0.0/24",
        new_prefix: 32,
    });
    assert.equal(maxSplit.count, 256);
    assert.equal(maxSplit.subnets[0], "10.0.0.0/32");
    assert.equal(maxSplit.subnets[255], "10.0.0.255/32");

    assert.throws(
        () =>
            subnetOps({
                operation: "split",
                cidr: "10.0.0.0/23",
                new_prefix: 32,
            }),
        /256/,
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "split",
                cidr: "2001:db8::/32",
                new_prefix: 41,
            }),
        /256/,
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "split",
                cidr: "10.0.0.0/24",
                new_prefix: 23,
            }),
        /Invalid new_prefix/,
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "split",
                cidr: "10.0.0.0/24",
                new_prefix: 33,
            }),
        /Invalid new_prefix/,
    );
});

test("subnet_ops summarize coalesces siblings, merges overlaps, and rejects mixed/invalid inputs", () => {
    assert.deepEqual(
        subnetOps({
            operation: "summarize",
            cidrs: [
                "192.168.1.0/24",
                "192.168.0.128/25",
                "192.168.0.0/26",
                "192.168.0.64/26",
                "192.168.0.10/32",
                "10.0.0.128/25",
                "10.0.1.0/25",
            ],
        }),
        {
            operation: "summarize",
            family: "ipv4",
            inputCount: 7,
            outputCount: 3,
            cidrs: ["10.0.0.128/25", "10.0.1.0/25", "192.168.0.0/23"],
        },
    );
    assert.deepEqual(
        subnetOps({
            operation: "summarize",
            cidrs: ["2001:db8:1::/48", "2001:db8:0::/48", "2001:db8:2::/47"],
        }),
        {
            operation: "summarize",
            family: "ipv6",
            inputCount: 3,
            outputCount: 1,
            cidrs: ["2001:db8::/46"],
        },
    );
    assert.deepEqual(
        subnetOps({
            operation: "summarize",
            cidrs: ["8000::/1", "::/1"],
        }),
        {
            operation: "summarize",
            family: "ipv6",
            inputCount: 2,
            outputCount: 1,
            cidrs: ["::/0"],
        },
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "summarize",
                cidrs: ["10.0.0.0/8", "2001:db8::/32"],
            }),
        /Mixed IPv4 and IPv6/,
    );
    assert.throws(
        () => subnetOps({ operation: "summarize", cidrs: [] }),
        /required/,
    );
    assert.throws(
        () =>
            subnetOps({
                operation: "summarize",
                cidrs: Array(101).fill("10.0.0.0/24"),
            }),
        /100/,
    );
});

test("subnet_ops summarize never returns more CIDRs than it was given", () => {
    // Inputs are aligned blocks, so the minimal cover needs at most one CIDR
    // per input. A staircase (::1/128, ::2/127, ::4/126, ...) is the most
    // fragmented union 100 inputs can make, and it stays at 100.
    const cidrs = Array.from({ length: 100 }, (_, k) => {
        const hex = (1n << BigInt(k)).toString(16).padStart(32, "0");
        return `${hex.match(/.{4}/g).join(":")}/${128 - k}`;
    });
    const result = subnetOps({ operation: "summarize", cidrs });
    assert.equal(result.outputCount, 100);
    assert.equal(result.cidrs[0], "::1/128");
    assert.equal(result.cidrs[99], "0:8::/29");
});

test("subnet_ops works over MCP and rejects invalid/missing parameters cleanly", async (t) => {
    const client = await clientFor(t);
    const res = await client.callTool({
        name: "subnet_ops",
        arguments: {
            operation: "summarize",
            cidrs: ["10.0.0.0/25", "10.0.0.128/25"],
        },
    });
    assert.notEqual(res.isError, true);
    assert.deepEqual(JSON.parse(res.content[0].text), {
        operation: "summarize",
        family: "ipv4",
        inputCount: 2,
        outputCount: 1,
        cidrs: ["10.0.0.0/24"],
    });

    for (const args of [
        { operation: "contains", cidr: "10.0.0.0/8" },
        { operation: "overlaps", target: "10.0.0.0/8" },
        { operation: "split", cidr: "10.0.0.0/24" },
        { operation: "summarize" },
        { operation: "contains", cidr: "010.0.0.0/8", target: "10.0.0.1" },
        { operation: "contains", cidr: "fe80::1%eth0/64", target: "fe80::1" },
        { operation: "split", cidr: "10.0.0.0/16", new_prefix: 25 },
    ]) {
        const err = await client.callTool({
            name: "subnet_ops",
            arguments: args,
        });
        assert.equal(err.isError, true, JSON.stringify(args));
    }
});

test("DNS lookup accepts the root name without accepting empty labels", async (t) => {
    const answer = {
        Status: 0,
        Question: [{ name: "", type: 2 }],
        Answer: [{ name: "", type: 2, TTL: 3600, data: "a.root-servers.net." }],
    };
    const stub = t.mock.method(globalThis, "fetch", async (input, init) => {
        const url = new URL(input);
        assert.equal(url.hostname, "cloudflare-dns.com");
        assert.equal(url.searchParams.get("name"), ".");
        assert.equal(url.searchParams.get("type"), "NS");
        assert.equal(new Headers(init.headers).has("authorization"), false);
        return Response.json(answer);
    });
    const client = await clientFor(t);
    const result = await client.callTool({
        name: "dns_lookup",
        arguments: { name: ".", type: "NS" },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text), answer);
    for (const name of ["", "..", "example..com", ".example.com"]) {
        const invalid = await client.callTool({
            name: "dns_lookup",
            arguments: { name, type: "NS" },
        });
        assert.equal(invalid.isError, true);
    }
    assert.equal(stub.mock.callCount(), 1);
});

test("Tor relays project the Onionoo summary and identify relays by fingerprint", async (t) => {
    // Verbatim live fixture: GET /summary?limit=2, 2026-11-30.
    const live = {
        version: "8.0",
        relays_published: "2026-11-30 10:00:00",
        relays: [
            {
                n: "BaumiMiddleRelays",
                f: "00045153816F644E78AD61BD2EDEFC7DA28587A4",
                a: ["91.66.247.27", "[2a02:810c:82:aa00:be24:11ff:fe7f:e9a3]"],
                r: false,
            },
            {
                n: "Quintex152",
                f: "0008D9640FE4947F73E355F67E20C2D290BBC72C",
                a: ["204.8.96.141", "[2620:7:6003::141]"],
                r: true,
            },
        ],
        relays_truncated: 10620,
        bridges_published: "2026-11-30 09:56:34",
        bridges: [],
        bridges_truncated: 3469,
    };
    let requests = 0;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        requests++;
        const url = new URL(input);
        assert.equal(url.hostname, "onionoo.torproject.org");
        assert.equal(url.pathname, "/summary");
        assert.equal(
            new Headers(init.headers).get("user-agent"),
            "Pollinations-Network/0.1 (hello@pollinations.ai)",
        );
        assert.equal(new Headers(init.headers).get("authorization"), null);
        assert.equal(new Headers(init.headers).get("cookie"), null);
        assert.ok(init.signal instanceof AbortSignal);
        if (url.searchParams.get("search") === "Baumi")
            return Response.json({
                ...live,
                relays: [live.relays[0]],
                relays_truncated: undefined,
            });
        return Response.json(live);
    });
    const c = await clientFor(t);
    const read = async (args) => {
        const result = await c.callTool({
            name: "tor_relays",
            arguments: args,
        });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
    };
    const searched = await read({ search: "Baumi", limit: 2 });
    assert.deepEqual(searched, {
        search: "Baumi",
        limit: 2,
        total: 1,
        published: "2026-11-30 10:00:00",
        relays: [
            {
                nickname: "BaumiMiddleRelays",
                fingerprint: "00045153816F644E78AD61BD2EDEFC7DA28587A4",
                addresses: [
                    "91.66.247.27",
                    "[2a02:810c:82:aa00:be24:11ff:fe7f:e9a3]",
                ],
                running: false,
            },
        ],
    });
    assert.equal(requests, 1);
    const listed = await read({});
    assert.equal(listed.search, null);
    assert.equal(listed.limit, 5);
    assert.equal(listed.total, 10622); // 2 returned + 10620 truncated
    assert.equal(listed.relays.length, 2);
    assert.equal(listed.relays[1].nickname, "Quintex152");
    assert.equal(listed.relays[1].running, true);
    assert.equal(requests, 2);
});

test("Tor relays reject bad inputs before I/O and expose upstream errors without retrying", async (t) => {
    const stub = t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(null, {
                status: 429,
                headers: { "retry-after": "60" },
            }),
    );
    const c = await clientFor(t);
    for (const args of [
        { search: "x".repeat(201) },
        { search: "Baumi", limit: 11 },
        { search: "Baumi", limit: 0 },
    ]) {
        assert.equal(
            (await c.callTool({ name: "tor_relays", arguments: args })).isError,
            true,
        );
    }
    assert.equal(stub.mock.callCount(), 0);
    const result = await c.callTool({
        name: "tor_relays",
        arguments: { search: "Baumi" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /429.*60/);
    assert.equal(stub.mock.callCount(), 1);
    stub.mock.mockImplementation(async () => Response.json({ version: "8.0" }));
    const malformed = await c.callTool({
        name: "tor_relays",
        arguments: { search: "Baumi" },
    });
    assert.equal(malformed.isError, true);
    assert.match(malformed.content[0].text, /unexpected response/);
});
