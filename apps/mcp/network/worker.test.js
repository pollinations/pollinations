import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { inspect } from "./tools/cidr.js";
import { lookup, readText } from "./tools/dns.js";
import { probe, publicUrl } from "./tools/http.js";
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
test("private Worker and public-internet routing in both environments", () => {
    const config = JSON.parse(
        readFileSync(new URL("./wrangler.jsonc", import.meta.url)),
    );
    for (const x of [config, config.env.staging]) {
        assert.equal(x.workers_dev, false);
        assert.equal(x.preview_urls, false);
        assert.deepEqual(x.routes, []);
    }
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
            "domain_whois",
            "http_probe",
            "inspect_cidr",
            "inspect_mac",
            "ip_whois",
            "subnet_ops",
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
                "domain_whois",
                "http_probe",
                "ip_whois",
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
    for (const cidr of ["10.0.0.1/33", "::/129", "hello"])
        assert.throws(() => inspect(cidr, []));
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
    t.mock.method(globalThis, "fetch", async (input, init) => {
        requests++;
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
test("tool schemas reject oversized inputs before I/O", async (t) => {
    const client = await clientFor(t);
    for (const [name, args] of [
        ["dns_lookup", { name: "a".repeat(255) }],
        ["dns_lookup", { name: "example.com", type: "65536" }],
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
