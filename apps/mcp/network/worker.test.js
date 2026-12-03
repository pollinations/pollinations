import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { inspect } from "./tools/cidr.js";
import { lookup, readText } from "./tools/dns.js";
import { dnssecValidate } from "./tools/dnssec.js";
import { probe, publicUrl } from "./tools/http.js";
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
            "dnssec_validate",
            "domain_whois",
            "http_probe",
            "inspect_cidr",
            "inspect_mac",
            "ip_whois",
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
                "dnssec_validate",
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
    // An out-of-range prefix is a tool error, not ipaddr's internal message.
    assert.throws(() => inspect("10.0.0.1/33", []), /IPv4 prefix must be 0-32/);
    assert.throws(() => inspect("::/129", []), /IPv6 prefix must be 0-128/);
    assert.throws(() => inspect("hello", []));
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
        ["dnssec_validate", { domain: "a".repeat(255) }],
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

// Real DoH (do=1) responses captured on 2026-12-03 from
// cloudflare-dns.com/dns-query: cloudflare.com is signed (ECDSA-P256, key tag
// 2371), com is its signed parent, io is the signed parent of unsigned
// ipinfo.io. Hardcoded so tests stay deterministic and offline.
const DNSSEC_FIXTURES = {
    "cloudflare.com/DNSKEY": {
        Status: 0,
        Answer: [
            {
                name: "cloudflare.com",
                type: 48,
                TTL: 3251,
                data: "256 3 13 oJMRESz5E4gYzS/q6XDrvU1qMPYIjCWzJaOau8XNEZeqCYKD5ar0IRd8KqXXFJkqmVfRvMGPmM1x8fGAa2XhSA==",
            },
            {
                name: "cloudflare.com",
                type: 48,
                TTL: 3251,
                data: "257 3 13 mdsswUyr3DPW132mOi8V9xESWE8jTo0dxCjjnopKl+GqJxpVXckHAeF+KkxLbxILfDLUT0rAK9iUzy1L53eKGQ==",
            },
            {
                name: "cloudflare.com",
                type: 46,
                TTL: 3251,
                data: "DNSKEY 13 2 3600 1801284941 1796014541 2371 cloudflare.com. v0sXcpVRdwnpzCusR1eT5ZM9QQhPvEWB+JgsOwgtMqYEGAsUagZ36Ryl+PTjbEcHXkZurPmm4GlOq24gQAErFA==",
            },
        ],
    },
    "cloudflare.com/DS": {
        Status: 0,
        Answer: [
            {
                name: "cloudflare.com",
                type: 43,
                TTL: 86400,
                data: "2371 13 2 32996839a6d808afe3eb4a795a0e6a7a39a76fc52ff228b22b76f6d63826f2b9",
            },
            {
                name: "cloudflare.com",
                type: 46,
                TTL: 86400,
                data: "DS 13 2 86400 1796605325 1795996325 65344 com. 5IhRJQehelBbpFpeiG1ZLzxg+CBHIhQHOSkML9gENhZ0Is5Zt+1aRd1jejqpMV3UsrkOqZN3whIpb7QeoWALoA==",
            },
        ],
    },
    "com/DNSKEY": {
        Status: 0,
        Answer: [
            {
                name: "com",
                type: 48,
                TTL: 9879,
                data: "256 3 13 vBLLq7dP9BoGpst/jDPHSoy1MHEYoXggjw+7v2yjzLWZg6CadVc4aIUSF2VO2o0Gm0eAIAgOt8seZnzFOEDBcQ==",
            },
            {
                name: "com",
                type: 48,
                TTL: 9879,
                data: "257 3 13 tx8EZRAd2+K/DJRV0S+hbBzaRPS/G6JVNBitHzqpsGlz8huE61Ms9ANe6NSDLKJtiTBqfTJWDAywEp1FCsEINQ==",
            },
            {
                name: "com",
                type: 46,
                TTL: 9879,
                data: "DNSKEY 13 1 86400 1796742155 1795445855 19718 com. rvuaXM7Xseq35IpJq6Pgtz/4jFI1AdopO2yDH/OpFwVKEqwhGaxInGx+58xeSo8FjvW5oE6AKY0mtBNXj0ilDQ==",
            },
        ],
    },
    "com/DS": { Status: 0 },
    "ipinfo.io/DNSKEY": { Status: 0 },
    "ipinfo.io/DS": { Status: 0 },
    "io/DNSKEY": {
        Status: 0,
        Answer: [
            {
                name: "io",
                type: 48,
                TTL: 276,
                data: "256 3 8 AwEAAaLKt9MqfC7gbAsdF1Ic7cjOsHoKw13bAgW/YyFP2I7MEBJwdlIJ5qnChMgmzoF9hYNNPsGTH4vzP57n1IsfakPUsC5SXpjXxfWb5FVkmlDecj1KDNiB3S67pGYDRl3DKOAsbNkOI+ESXsJG6dGgnxVdY5cESKNY2kz2SHA2v045",
            },
            {
                name: "io",
                type: 48,
                TTL: 276,
                data: "256 3 8 AwEAAbVN4merOsI+7SogMySBo5hFYd7scbXjPADbHfNXggfe9rB+PbYTkY7coO4MY/Uq7sC5CMfrStpdi3bvhNtUAvIDrPMiYL+PQk3qMLSeptJT+JDmf2ZN4qKzv5Mxh/QOdfdYLVG4vAtMYsGkH1Yo7hJ237dWcWdbRdTx7cwPLly5",
            },
            {
                name: "io",
                type: 48,
                TTL: 276,
                data: "257 3 8 AwEAAdgV7ipvizPjJNDZ1O5Ea7hmp+qelixmzCqWbwPH00VOKvlEcWfM/PKGLt+Phj9jVJqDytWIm7Ff7+fUaRMPzMuUW2Z7ViLitxH4iNtKtwU+DMzdGpzRMXFAF1WdbxCF5lWoK0MHsIR5oD9VkwopkttyGnKjYhTDNObYHg8Mi5E9j0FjU4OEpKw6NbZduVKp2pRBBejm/8WKq0O1PukchMa6TQIJlYNsJZNzD1QLcKZWEup+fTvqzAWiK2Su6rlDC7rgwe6OjhrT2ejqlORp3h5S4WJGi3haUczvA/O5GYjhGmXxp5CJ01RJSYG0BsbY1tpEX+9Y4+GhS/nf8Qo0iDc=",
            },
            {
                name: "io",
                type: 48,
                TTL: 276,
                data: "257 3 8 AwEAAeEq7xf1mGKTMMZat1vKp9JM2b86r0WkXJJHokIWULsqpIk881lS8H+KpvkYaWGJ9UGeoBai9Q+rvjR12YDZoVO8V3qoNJVFTzTOpe6AA9A6XgedL1mOl7zswAnVU7gUhsYLzMUfK2yruVs/AIgzyfPw1eLG990HvsFfk/IYWfS7a9euPkPNgRtor7YqKc7Kl40eSF4xWEm/tGBrbnkplEQhKh0ugw2XrjsfwitHtvI3QQwNGCz2yvsyve0jYJOXvf+JOZOpJTyqm0kby/Yxnr9KzzEfAyuObGwHrSOZf6eE8KjY1gdr9D4xYMWLqx/1j201mNgRLIVnQkSqIUOkxRk=",
            },
            {
                name: "io",
                type: 46,
                TTL: 276,
                data: "DNSKEY 8 1 3600 1797612502 1795792702 38690 io. USnKq50qqJIYrIOA94R1pyEqkx93XeYsEyVlK2U6in8RzDtHdz38eezPK3rvVaFzjst+f2R5Ujmjvr9DjVQEUTzP1OnxDYaHYc2fyOHJ3xjztFey7BExFDLxj2Q7BfU/LUJM5ys92a31chGbdMlGrdKnBBkVWhE7qLB/xV4UxyUXrusnXDZWxYTLgQ2uwtk3Vk7G7xlH7dt26LWmZFa1e3hVo+yhehtZ7BV0fLHz2kDEqqO1/yxDLxrcDmb7pF2O7On5iOAHBdU9x5jFhHA2VrsIF7lYMklG55jlMbUMUIlLBKFBvpcZ+hK7+uQUYSGxPjiy6zh3MZvBlrTe0yCl0g==",
            },
        ],
    },
};

// Sits inside every fixture RRSIG validity window (2026-11-29 to 2027-01-30),
// so time does not make the fixture tests flaky.
const DNSSEC_NOW = () => 1796500000;

function fixtureQuery(overrides = {}) {
    return async (name, type) => {
        const key = `${name}/${type}`;
        const fixture = overrides[key] ?? DNSSEC_FIXTURES[key];
        if (!fixture) throw new Error(`unexpected dnssec fixture query ${key}`);
        return structuredClone(fixture);
    };
}

// Tamper with answer records: flip one byte of the trailing base64 (RRSIG
// signature / DNSKEY key material) or the first digest nibble (DS).
function tampered(fixtureKey, type, mode) {
    const response = structuredClone(DNSSEC_FIXTURES[fixtureKey]);
    for (const record of response.Answer ?? []) {
        if (record.type !== type) continue;
        const parts = record.data.trim().split(/\s+/);
        if (mode === "flip64") {
            const bytes = Uint8Array.from(atob(parts.at(-1)), (c) =>
                c.charCodeAt(0),
            );
            bytes[bytes.length - 1] ^= 0xff;
            parts[parts.length - 1] = btoa(String.fromCharCode(...bytes));
        } else if (mode === "flipHex") {
            parts[3] =
                (parseInt(parts[3].slice(0, 2), 16) ^ 0xff)
                    .toString(16)
                    .padStart(2, "0") + parts[3].slice(2);
        } else if (mode === "alg7") {
            parts[1] = "7"; // RSASHA1-NSEC3-SHA1: real but not verifiable here
        }
        record.data = parts.join(" ");
    }
    return response;
}

test("dnssec_validate proves the secure chain for a signed zone", async () => {
    const verdict = await dnssecValidate("cloudflare.com", {
        query: fixtureQuery(),
        now: DNSSEC_NOW,
    });
    assert.deepEqual(verdict, {
        domain: "cloudflare.com",
        status: "secure",
        algorithm: 13,
        key_tag: 2371,
        ds_match: true,
        reasons: [
            "DNSKEY RRset signature verified with algorithm ECDSA-P256-SHA256 (key tag 2371)",
            "DS record matches DNSKEY at parent zone com",
            "parent zone com DNSKEY RRset self-signature verified",
        ],
    });
});

test("dnssec_validate reports bogus when a signature byte is tampered", async () => {
    const verdict = await dnssecValidate("cloudflare.com", {
        query: fixtureQuery({
            "cloudflare.com/DNSKEY": tampered(
                "cloudflare.com/DNSKEY",
                46,
                "flip64",
            ),
        }),
        now: DNSSEC_NOW,
    });
    assert.equal(verdict.status, "bogus");
    assert.equal(verdict.ds_match, null);
    assert.match(verdict.reasons[0], /signature verification failed/);
});

test("dnssec_validate reports bogus when the parent DS digest does not match", async () => {
    const verdict = await dnssecValidate("cloudflare.com", {
        query: fixtureQuery({
            "cloudflare.com/DS": tampered("cloudflare.com/DS", 43, "flipHex"),
        }),
        now: DNSSEC_NOW,
    });
    assert.equal(verdict.status, "bogus");
    assert.equal(verdict.ds_match, false);
    assert.match(verdict.reasons.at(-1), /no DS record matches any DNSKEY/);
});

test("dnssec_validate reports unsigned zones as insecure without guessing", async () => {
    const verdict = await dnssecValidate("ipinfo.io", {
        query: fixtureQuery(),
        now: DNSSEC_NOW,
    });
    assert.deepEqual(verdict, {
        domain: "ipinfo.io",
        status: "insecure",
        algorithm: null,
        key_tag: null,
        ds_match: null,
        reasons: ["zone ipinfo.io has no DNSKEY RRset"],
    });
});

test("dnssec_validate reports expired signatures as bogus and unsupported algorithms as unverified", async () => {
    const expired = await dnssecValidate("cloudflare.com", {
        query: fixtureQuery(),
        now: () => 1996500000, // long after every fixture signature expires
    });
    assert.equal(expired.status, "bogus");
    assert.match(expired.reasons[0], /RRSIG validity window/);

    const unsupported = await dnssecValidate("cloudflare.com", {
        query: fixtureQuery({
            "cloudflare.com/DNSKEY": tampered(
                "cloudflare.com/DNSKEY",
                46,
                "alg7",
            ),
        }),
        now: DNSSEC_NOW,
    });
    assert.equal(unsupported.status, "insecure");
    assert.equal(unsupported.algorithm, 7);
    assert.deepEqual(unsupported.reasons, ["algorithm not verified: 7"]);
});

test("dnssec_validate demotes to insecure when the parent chain breaks", async () => {
    const unsignedParent = await dnssecValidate("cloudflare.com", {
        query: fixtureQuery({ "com/DNSKEY": { Status: 0 } }),
        now: DNSSEC_NOW,
    });
    assert.equal(unsignedParent.status, "insecure");
    assert.equal(unsignedParent.ds_match, true);
    assert.match(unsignedParent.reasons.at(-1), /zone com has no DNSKEY RRset/);

    const apex = await dnssecValidate("com", {
        query: fixtureQuery(),
        now: DNSSEC_NOW,
    });
    assert.equal(apex.status, "insecure");
    assert.match(apex.reasons.at(-1), /no parent zone to anchor trust/);
});

test("dnssec_validate survives NXDOMAIN and resolver failures as structured errors", async () => {
    const nxdomain = await dnssecValidate("missing.example", {
        query: async () => ({ Status: 3 }),
        now: DNSSEC_NOW,
    });
    assert.equal(nxdomain.status, "insecure");
    assert.deepEqual(nxdomain.reasons, ["domain does not exist (NXDOMAIN)"]);

    await assert.rejects(
        dnssecValidate("cloudflare.com", {
            query: async () => {
                throw new Error("connection reset");
            },
            now: DNSSEC_NOW,
        }),
        /dnssec query for cloudflare.com\/DNSKEY failed: connection reset/,
    );
});
