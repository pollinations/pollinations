import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { crc32 } from "node:zlib";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Resvg } from "@resvg/resvg-js";
import jsQR from "jsqr";
import worker from "./worker.js";

async function clientFor(t, modern = false) {
    const client = new Client(
        { name: "calculators-test", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(
            new URL("https://calculators.internal/"),
            {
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
async function call(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
}
test("private deployment has no public routes or preview URLs", () => {
    const config = JSON.parse(
        readFileSync(
            new URL("./wrangler.jsonc", import.meta.url),
            "utf8",
        ).replace(/^\s*\/\/.*$/gm, ""),
    );
    for (const env of [config, config.env.staging]) {
        assert.equal(env.workers_dev, false);
        assert.equal(env.preview_urls, false);
        assert.deepEqual(env.routes, []);
    }
});
test("private Worker leaves other routes to Gen", async () => {
    assert.equal(
        (await worker.fetch(new Request("https://calculators/mcp"))).status,
        404,
    );
});
for (const modern of [false, true])
    test(`stateless protocol ${modern ? "modern" : "legacy"}: list and call`, async (t) => {
        const client = await clientFor(t, modern);
        assert.equal(client.getProtocolEra(), modern ? "modern" : "legacy");
        assert.deepEqual(
            (await client.listTools()).tools.map((x) => x.name).sort(),
            [
                "currency_convert",
                "currency_list",
                "currency_rates",
                "check_contrast",
                "compare_versions",
                "to_fraction",
                "convert_number_base",
                "check_digit",
                "integer_math",
                "loan_payment",
                "diff_text",
                "create_qr",
                "hash_text",
                "inspect_unicode",
                "next_cron_runs",
                "rank_palette",
                "time_convert",
                "checksum_crc32",
                "id_inspect",
                "url_parse",
                "levenshtein",
                "transform_encoding",
                "text_stats",
                "time_math",
            ].sort(),
        );
        const converted = await call(client, "time_convert", {
            time: "2026-01-01T00:00:00Z",
            to_timezones: ["Asia/Kathmandu"],
        });
        assert.equal(converted.utc, "2026-01-01T00:00:00Z");
        assert.match(converted.zones["Asia/Kathmandu"], /\+05:45/);
    });
test("time conversion handles DST, fractional offsets and invalid dates", async (t) => {
    const client = await clientFor(t);
    const winter = await call(client, "time_convert", {
        time: "2026-01-10T12:00:00",
        from_timezone: "Europe/Berlin",
        to_timezones: ["UTC", "Asia/Kathmandu"],
    });
    assert.equal(winter.utc, "2026-01-10T11:00:00Z");
    assert.match(winter.zones["Asia/Kathmandu"], /16:45:00\+05:45/);
    assert.equal(
        (
            await call(client, "time_convert", {
                time: "2026-07-10T12:00:00",
                from_timezone: "Europe/Berlin",
            })
        ).utc,
        "2026-07-10T10:00:00Z",
    );
    for (const args of [
        { time: "2026-03-29T02:30:00", from_timezone: "Europe/Berlin" },
        { time: "2026-10-25T02:30:00", from_timezone: "Europe/Berlin" },
        { time: "2026-02-30T12:00:00Z" },
        { time: "2026-07-01T12:00:00+02:00[Europe/Berlin]" },
        { time: "2026-01-10T25:00:00Z" },
        { time: "2026-01-10T12:00:00Z", from_timezone: "Europe/Berlin" },
        { time: "2026-01-10T12:00:00Z", to_timezones: ["Not/AZone"] },
    ])
        assert.equal(
            (await client.callTool({ name: "time_convert", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    assert.equal(
        (
            await call(client, "time_convert", {
                time: "2026-10-25T02:30:00+02:00",
            })
        ).utc,
        "2026-10-25T00:30:00Z",
    );
});
test("date math clamps month ends, supports reverse intervals and rejects conflicting inputs", async (t) => {
    const client = await clientFor(t);
    assert.equal(
        (
            await call(client, "time_math", {
                start: "2024-01-31T10:00:00Z",
                changes: { months: 1 },
            })
        ).result,
        "2024-02-29T10:00:00Z",
    );
    assert.equal(
        (
            await call(client, "time_math", {
                start: "2024-02-29T10:00:00Z",
                changes: { years: 1 },
            })
        ).result,
        "2025-02-28T10:00:00Z",
    );
    assert.equal(
        (
            await call(client, "time_math", {
                start: "2026-01-01T00:00:00Z",
                changes: { months: -1 },
            })
        ).result,
        "2025-12-01T00:00:00Z",
    );
    assert.equal(
        (
            await call(client, "time_math", {
                start: "2026-01-02T00:00:00Z",
                end: "2026-01-01T00:00:00Z",
            })
        ).totalSeconds,
        -86400,
    );
    for (const args of [
        { start: "2026-01-01" },
        { start: "2026-01-01", changes: {}, end: "2026-01-02" },
    ])
        assert.equal(
            (await client.callTool({ name: "time_math", arguments: args }))
                .isError,
            true,
        );
    // An empty changes object must name the argument instead of surfacing
    // Temporal's "No valid fields: days,hours,microseconds,..." TypeError.
    const emptyChanges = await client.callTool({
        name: "time_math",
        arguments: { start: "2026-01-01", changes: {} },
    });
    assert.equal(emptyChanges.isError, true);
    assert.match(
        emptyChanges.content[0].text,
        /changes needs at least one unit/,
    );
});
test("cron uses exclusive starts, OR semantics, DST and bounded impossible schedules", {
    timeout: 10000,
}, async (t) => {
    const client = await clientFor(t);
    const runs = await call(client, "next_cron_runs", {
        expression: "0 9 * * 1-5",
        timezone: "Europe/Berlin",
        start: "2026-03-27T08:00:00Z",
        count: 2,
    });
    assert.deepEqual(
        runs.runs.map((x) => x.utc),
        ["2026-03-30T07:00:00Z", "2026-03-31T07:00:00Z"],
    );
    const or = await call(client, "next_cron_runs", {
        expression: "0 0 1 * 1",
        start: "2026-06-02T00:00:00Z",
        count: 1,
    });
    assert.equal(or.runs[0].utc, "2026-06-08T00:00:00Z");
    const hourly = await call(client, "next_cron_runs", {
        expression: "0 * * * *",
        timezone: "Europe/Berlin",
        start: "2026-03-29T00:00:00Z",
        count: 4,
    });
    assert.deepEqual(
        hourly.runs.map((run) => run.utc),
        [
            "2026-03-29T01:00:00Z",
            "2026-03-29T02:00:00Z",
            "2026-03-29T03:00:00Z",
            "2026-03-29T04:00:00Z",
        ],
    );
    const gap = await call(client, "next_cron_runs", {
        expression: "30 2 * * *",
        timezone: "Europe/Berlin",
        start: "2026-03-28T02:00:00Z",
        count: 1,
    });
    assert.equal(gap.runs[0].local, "2026-03-29T03:30:00+02:00[Europe/Berlin]");
    const fold = await call(client, "next_cron_runs", {
        expression: "30 2 * * *",
        timezone: "Europe/Berlin",
        start: "2026-10-24T02:00:00Z",
        count: 2,
    });
    assert.deepEqual(
        fold.runs.map((run) => run.utc),
        ["2026-10-25T00:30:00Z", "2026-10-26T01:30:00Z"],
    );
    assert.deepEqual(
        (
            await call(client, "next_cron_runs", {
                expression: "0 0 31 2 *",
                start: "2026-01-01T00:00:00Z",
            })
        ).runs,
        [],
    );
    for (const args of [
        { expression: "* * * * * *" },
        { expression: "60 * * * *" },
        { expression: "* * * * *", count: 21 },
        { expression: "* * * * *", timezone: "No/Zone" },
        { expression: "* * * * *", start: "2026-02-30T00:00:00Z" },
    ])
        assert.equal(
            (await client.callTool({ name: "next_cron_runs", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
});
test("loan payment amortizes at fixed rates and rejects partial periods", async (t) => {
    const client = await clientFor(t);
    const mortgage = await call(client, "loan_payment", {
        principal: 100000,
        annual_rate_percent: 6,
        years: 30,
        payments_per_year: 12,
    });
    assert.equal(mortgage.payment, 599.55);
    assert.equal(mortgage.total_paid, 215838.19);
    assert.equal(mortgage.total_interest, 115838.19);
    assert.equal(mortgage.periods, 360);

    const zero = await call(client, "loan_payment", {
        principal: 1000,
        annual_rate_percent: 0,
        years: 1,
    });
    assert.equal(zero.payment, 83.33);
    assert.equal(zero.total_paid, 1000);
    assert.equal(zero.total_interest, 0);

    // Tiny rates must stay finite and close to principal/periods; cancellation
    // in 1 - exp(-x) used to return Infinity here.
    for (const annual_rate_percent of [1e-12, 1e-15]) {
        const tiny = await call(client, "loan_payment", {
            principal: 1000,
            annual_rate_percent,
            years: 1,
        });
        assert.equal(tiny.payment, 83.33);
        assert.equal(tiny.total_paid, 1000);
        assert.equal(tiny.total_interest, 0);
    }

    const high = await call(client, "loan_payment", {
        principal: 1000,
        annual_rate_percent: 12,
        years: 1,
    });
    assert.equal(high.payment, 88.85);
    assert.equal(high.total_paid, 1066.19);
    assert.equal(high.total_interest, 66.19);

    for (const args of [
        { principal: 0, annual_rate_percent: 6, years: 30 },
        { principal: 1000, annual_rate_percent: -1, years: 1 },
        { principal: 1000, annual_rate_percent: 6, years: 0 },
        {
            principal: 1000,
            annual_rate_percent: 6,
            years: 2.5,
            payments_per_year: 1,
        },
    ]) {
        assert.equal(
            (
                await client.callTool({
                    name: "loan_payment",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("contrast uses real ratios, with shorthand and sorted palette", async (t) => {
    const client = await clientFor(t);
    assert.equal(
        (
            await call(client, "check_contrast", {
                foreground: "#000",
                background: "#fff",
            })
        ).ratio,
        21,
    );
    const borderline = await call(client, "check_contrast", {
        foreground: "#777",
        background: "#fff",
    });
    assert.equal(borderline.wcag_2_2.normal_text.aa, false);
    assert.equal(borderline.wcag_2_2.large_text.aa, true);
    const rounded = await call(client, "check_contrast", {
        foreground: "#6e7978",
        background: "#fff",
    });
    assert.equal(rounded.ratio, 4.5);
    assert.equal(rounded.wcag_2_2.normal_text.aa, false);
    const palette = await call(client, "rank_palette", {
        background: "#fff",
        colors: ["#aaa", "#000", "#fff"],
    });
    assert.deepEqual(
        palette.colors.map((c) => c.color),
        ["#000000", "#aaaaaa", "#ffffff"],
    );
});
test("Unicode flags lookalikes and invisible characters without calling the network", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "inspect_unicode", {
        text: "pаy\u200b👋",
    });
    assert.equal(result.codePointCount, 5);
    assert.equal(result.confusableSkeleton, "pay👋");
    assert.deepEqual(
        result.suspicious.map((x) => x.codePoint),
        ["U+0430", "U+200B"],
    );
    assert.equal(
        (await call(client, "inspect_unicode", { text: "👋".repeat(4000) }))
            .codePointCount,
        4000,
    );
    assert.equal(
        (
            await client.callTool({
                name: "inspect_unicode",
                arguments: { text: "a".repeat(4001) },
            })
        ).isError,
        true,
    );
});
test("QR generates real SVG and rejects empty or oversized UTF-8 payloads", async (t) => {
    const client = await clientFor(t);
    const qr = await client.callTool({
        name: "create_qr",
        arguments: { text: "https://pollinations.ai/你好" },
    });
    assert.notEqual(qr.isError, true);
    assert.match(qr.content[0].text, /<svg[^>]+viewBox=/);
    assert.match(qr.content[0].text, /<path/);
    const rendered = new Resvg(qr.content[0].text, {
        fitTo: { mode: "width", value: 360 },
    }).render();
    const decoded = jsQR(
        new Uint8ClampedArray(rendered.pixels),
        rendered.width,
        rendered.height,
    );
    assert.equal(decoded?.data, "https://pollinations.ai/你好");
    const accented = await client.callTool({
        name: "create_qr",
        arguments: { text: "Café — Ω 👋" },
    });
    assert.notEqual(accented.isError, true);
    const accentedImage = new Resvg(accented.content[0].text, {
        fitTo: { mode: "width", value: 360 },
    }).render();
    assert.equal(
        jsQR(
            new Uint8ClampedArray(accentedImage.pixels),
            accentedImage.width,
            accentedImage.height,
        )?.data,
        "Café — Ω 👋",
    );
    for (const text of ["", "👋".repeat(1000), "a".repeat(2000)]) {
        const result = await client.callTool({
            name: "create_qr",
            arguments: { text, error_correction: "high" },
        });
        assert.equal(result.isError, true);
    }
    // 2400 bytes fits level low but not the default medium, and the tool must
    // name the level instead of returning lean-qr's bare "lean-qr error 4".
    const tooLong = await client.callTool({
        name: "create_qr",
        arguments: { text: "a".repeat(2400) },
    });
    assert.equal(tooLong.isError, true);
    assert.match(
        tooLong.content[0].text,
        /too long for medium error correction/,
    );
    assert.equal(
        (
            await client.callTool({
                name: "create_qr",
                arguments: { text: "a".repeat(2953), error_correction: "low" },
            })
        ).isError,
        undefined,
    );
});

test("time duration preserves nanoseconds", async (t) => {
    const result = await call(await clientFor(t), "time_math", {
        start: "2026-01-01T00:00:00.000000001Z",
        end: "2026-01-01T00:00:00.000000002Z",
    });
    assert.equal(result.totalSeconds, 1e-9);
});

test("currency tools use fixed public rates without forwarding caller credentials", async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const target = new URL(url);
        requests.push(target);
        assert.equal(target.hostname, "api.frankfurter.dev");
        assert.equal(new Headers(options.headers).get("authorization"), null);
        assert.equal(new Headers(options.headers).get("cookie"), null);
        assert.ok(options.signal instanceof AbortSignal);
        return Response.json(
            target.pathname.endsWith("currencies")
                ? { EUR: "Euro", USD: "US Dollar" }
                : { base: "EUR", date: "2025-01-03", rates: { USD: 1.0299 } },
        );
    });
    const client = await clientFor(t);
    const converted = await call(client, "currency_convert", {
        amount: 100,
        from: "EUR",
        to: "USD",
        date: "2025-01-03",
    });
    assert.equal(converted.converted, 102.99);
    assert.equal(requests[0].searchParams.get("base"), "EUR");
    assert.equal(requests[0].searchParams.get("symbols"), "USD");
    assert.deepEqual(
        (
            await call(client, "currency_rates", {
                base: "EUR",
                symbols: ["USD"],
                date: "2025-01-03",
            })
        ).rates,
        { USD: 1.0299 },
    );
    // An out-of-range month or day must fail validation, not throw a RangeError
    // from toISOString() on an Invalid Date.
    for (const date of ["2025-13-01", "2025-01-32"]) {
        const rejected = await client.callTool({
            name: "currency_convert",
            arguments: { amount: 1, from: "EUR", to: "USD", date },
        });
        assert.equal(rejected.isError, true, date);
        assert.match(rejected.content[0].text, /not a calendar date/);
    }
    assert.equal(requests.length, 2);
    assert.equal((await call(client, "currency_list")).EUR, "Euro");
});

test("hash_text digests UTF-8 text with Web Crypto and rejects empty input", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(await call(client, "hash_text", { text: "abc" }), {
        algorithm: "sha256",
        hex: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        base64: "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
        bytes: 32,
    });
    const sha1 = await call(client, "hash_text", {
        text: "abc",
        algorithm: "sha1",
    });
    assert.equal(sha1.hex, "a9993e364706816aba3e25717850c26c9cd0d89d");
    assert.equal(sha1.bytes, 20);
    assert.equal(
        (await call(client, "hash_text", { text: "abc", algorithm: "sha384" }))
            .bytes,
        48,
    );
    assert.equal(
        (await call(client, "hash_text", { text: "abc", algorithm: "sha512" }))
            .bytes,
        64,
    );
    assert.equal(
        (await call(client, "hash_text", { text: "héllo 👋" })).hex,
        "241bff4036211b66e25dc44c43c7305feb99e7a62b953f03c3597ad0593c508f",
    );
    for (const args of [{}, { text: "" }, { text: "abc", algorithm: "md5" }])
        assert.equal(
            (await client.callTool({ name: "hash_text", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
});

test("compare_versions orders by SemVer precedence, not string order", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "compare_versions", {
            versions: ["1.10.0", "1.9.0", "2.0.0-rc.1", "2.0.0"],
        }),
        {
            sorted: ["1.9.0", "1.10.0", "2.0.0-rc.1", "2.0.0"],
            newest: "2.0.0",
            oldest: "1.9.0",
            equal: false,
        },
    );
    // A prerelease sorts before its release. Build metadata is ignored for
    // precedence but preserved in the returned strings.
    assert.deepEqual(
        await call(client, "compare_versions", {
            versions: ["1.0.0-rc.1", "1.0.0+build.5", "1.0.0"],
        }),
        {
            sorted: ["1.0.0-rc.1", "1.0.0+build.5", "1.0.0"],
            newest: "1.0.0",
            oldest: "1.0.0-rc.1",
            equal: false,
        },
    );
    assert.deepEqual(
        await call(client, "compare_versions", {
            versions: ["1.2.3+build.1", "1.2.3+build.2"],
        }),
        {
            sorted: ["1.2.3+build.1", "1.2.3+build.2"],
            newest: "1.2.3+build.2",
            oldest: "1.2.3+build.1",
            equal: true,
        },
    );
    // Parts above Number.MAX_SAFE_INTEGER stay distinct in the core version.
    assert.deepEqual(
        await call(client, "compare_versions", {
            versions: ["9007199254740993.0.0", "9007199254740992.0.0"],
        }),
        {
            sorted: ["9007199254740992.0.0", "9007199254740993.0.0"],
            newest: "9007199254740993.0.0",
            oldest: "9007199254740992.0.0",
            equal: false,
        },
    );
    // Numeric prerelease identifiers stay distinct above the safe range too.
    assert.deepEqual(
        await call(client, "compare_versions", {
            versions: ["1.0.0-9007199254740993", "1.0.0-9007199254740992"],
        }),
        {
            sorted: ["1.0.0-9007199254740992", "1.0.0-9007199254740993"],
            newest: "1.0.0-9007199254740993",
            oldest: "1.0.0-9007199254740992",
            equal: false,
        },
    );
    for (const args of [
        {},
        { versions: ["1.2.3"] },
        { versions: ["1.2.3", "latest"] },
        { versions: ["1.2", "1.2.3"] },
    ])
        assert.equal(
            (
                await client.callTool({
                    name: "compare_versions",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
});

test("to_fraction converts decimals and reduces fractions exactly", async (t) => {
    const client = await clientFor(t);
    for (const [input, expected] of [
        ["0.5", "1/2"],
        ["1.5", "3/2"],
        ["0.25", "1/4"],
        ["4/6", "2/3"],
        ["-2.5", "-5/2"],
        ["+2.5", "5/2"],
        ["3.14159", "314159/100000"],
        // Exact through BigInt: this is the value a float would round to 1/3.
        ["0.3333333333333333", "3333333333333333/10000000000000000"],
        ["9360/1260", "52/7"],
        ["4/2", "2"],
        ["0.1", "1/10"],
    ]) {
        assert.deepEqual(
            await call(client, "to_fraction", { value: input }),
            { fraction: expected },
            input,
        );
    }
});

test("to_fraction rejects malformed input", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        { value: "" },
        { value: "abc" },
        { value: "1.2.3" },
        { value: "1/0" },
        { value: "1/2/3" },
        { value: "1 / 2" },
        { value: "--5" },
        // A sign with nothing after it: the bare "+" and "-" already fall through to the
        // empty check, and the dotted forms would otherwise parse as a whole number of 0.
        { value: "." },
        { value: "+." },
        { value: "-." },
        { value: "+" },
        { value: "-" },
    ]) {
        assert.equal(
            (await client.callTool({ name: "to_fraction", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("diff_text produces a minimal unified diff with line counts", async (t) => {
    const client = await clientFor(t);

    const changed = await call(client, "diff_text", {
        before: "a\nb\nc\n",
        after: "a\nB\nc\n",
        context: 3,
    });
    assert.equal(changed.diff, "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c");
    assert.equal(changed.added, 1);
    assert.equal(changed.removed, 1);

    const identical = await call(client, "diff_text", {
        before: "a\n",
        after: "a\n",
        context: 3,
    });
    assert.deepEqual(identical, { diff: "", added: 0, removed: 0 });

    // Empty text has zero lines, so the hunk starts at 0 and there is nothing to remove.
    const inserted = await call(client, "diff_text", {
        before: "",
        after: "x\n",
        context: 3,
    });
    assert.equal(inserted.diff, "@@ -0,0 +1 @@\n+x");
    assert.equal(inserted.added, 1);
    assert.equal(inserted.removed, 0);

    // A single changed line in the middle keeps only one line of context either side.
    const narrow = await call(client, "diff_text", {
        before: "1\n2\n3\n4\n5\n6\n7\n8\n9\n10",
        after: "1\n2\n3\n4\nX\n6\n7\n8\n9\n10",
        context: 1,
    });
    assert.equal(narrow.diff, "@@ -4,3 +4,3 @@\n 4\n-5\n+X\n 6");

    // The script is minimal: moving one line must report one removal and one addition,
    // not a whole-block replacement.
    const moved = await call(client, "diff_text", {
        before: "a\nb\nc\nd\n",
        after: "b\nc\nd\na\n",
        context: 0,
    });
    assert.equal(moved.added, 1);
    assert.equal(moved.removed, 1);
});

test("diff_text reports a missing final newline the way diff(1) does", async (t) => {
    const client = await clientFor(t);

    // Same text, only the terminator changed: a replacement, with the marker right after
    // the line it describes.
    const added = await call(client, "diff_text", {
        before: "a",
        after: "a\n",
        context: 3,
    });
    assert.equal(
        added.diff,
        "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a",
    );
    assert.equal(added.added, 1);
    assert.equal(added.removed, 1);

    const removed = await call(client, "diff_text", {
        before: "a\n",
        after: "a",
        context: 3,
    });
    assert.equal(
        removed.diff,
        "@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file",
    );
    assert.equal(removed.added, 1);
    assert.equal(removed.removed, 1);

    // Neither side ends with a newline, so both rendered lines carry the marker.
    const both = await call(client, "diff_text", {
        before: "a",
        after: "b",
        context: 3,
    });
    assert.equal(
        both.diff,
        "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file",
    );

    // The incomplete last line sits outside the hunk, so nothing is printed for it: the
    // marker belongs to a rendered line, not to the file as a whole.
    // Line 10 is the one without a terminator, and it sits outside the hunk, so GNU
    // prints nothing for it. This is the case the previous revision got wrong by
    // appending a single marker for the whole diff.
    const outside = await call(client, "diff_text", {
        before: "1\n2\n3\n4\n5\n6\n7\n8\n9\n10",
        after: "1\n2\n3\n4\nX\n6\n7\n8\n9\n10",
        context: 1,
    });
    assert.equal(outside.diff, "@@ -4,3 +4,3 @@\n 4\n-5\n+X\n 6");
});

test("diff_text rejects input past the line cap", async (t) => {
    const client = await clientFor(t);
    const tooMany = Array.from({ length: 2001 }, (_, i) => `line ${i}`).join(
        "\n",
    );
    const result = await client.callTool({
        name: "diff_text",
        arguments: { before: tooMany, after: "x" },
    });
    assert.equal(result.isError, true);
});

test("convert_number_base is exact past the safe integer range", async (t) => {
    const client = await clientFor(t);
    // 2^128, a value a hash or key conversion would carry. Number loses this.
    const big = await call(client, "convert_number_base", {
        value: "340282366920938463463374607431768211456",
        from_base: 10,
        to_base: 16,
    });
    assert.equal(big.value, "100000000000000000000000000000000");
    assert.equal(big.decimal, "340282366920938463463374607431768211456");
});

test("convert_number_base handles signs and mixed alphabets", async (t) => {
    const client = await clientFor(t);
    assert.equal(
        (
            await call(client, "convert_number_base", {
                value: "FF",
                from_base: 16,
            })
        ).value,
        "ff",
    );
    assert.equal(
        (
            await call(client, "convert_number_base", {
                value: "-255",
                from_base: 10,
                to_base: 8,
            })
        ).value,
        "-377",
    );
    assert.equal(
        (
            await call(client, "convert_number_base", {
                value: "11111111",
                from_base: 2,
                to_base: 8,
            })
        ).value,
        "377",
    );
    assert.equal(
        (
            await call(client, "convert_number_base", {
                value: "z",
                from_base: 36,
                to_base: 10,
            })
        ).value,
        "35",
    );
});

test("convert_number_base rejects digits that do not exist in the source base", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        { value: "12", from_base: 2 },
        { value: "ff", from_base: 10 },
        { value: "", from_base: 10 },
        { value: "10", from_base: 1 },
        { value: "10", to_base: 37 },
    ]) {
        assert.equal(
            (
                await client.callTool({
                    name: "convert_number_base",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("check_digit validates published test numbers", async (t) => {
    const client = await clientFor(t);

    // The standard Luhn test value, and the same value with one digit changed.
    assert.deepEqual(
        await call(client, "check_digit", {
            scheme: "luhn",
            value: "4539578763621486",
        }),
        { valid: true, expected: null },
    );
    assert.deepEqual(
        await call(client, "check_digit", {
            scheme: "luhn",
            value: "4539578763621487",
        }),
        { valid: false, expected: "6" },
    );

    // IBAN modulo 97, including a wrong check pair, spaced as it is written by hand.
    assert.equal(
        (
            await call(client, "check_digit", {
                scheme: "iban",
                value: "GB82 WEST 1234 5698 7654 32",
            })
        ).valid,
        true,
    );
    assert.deepEqual(
        await call(client, "check_digit", {
            scheme: "iban",
            value: "GB83WEST12345698765432",
        }),
        { valid: false, expected: "82" },
    );

    // 00, 01 and 99 are congruent to valid pairs modulo 97, but ISO 13616
    // only issues check digits 02-98. The canonical pair here is 97.
    for (const value of [
        "DE00485025511669636559",
        "DE01485025511669636559",
        "DE02485025511669636559",
        "DE98485025511669636559",
        "DE99485025511669636559",
    ]) {
        assert.deepEqual(
            await call(client, "check_digit", { scheme: "iban", value }),
            { valid: false, expected: "97" },
            value,
        );
    }
    assert.equal(
        (
            await call(client, "check_digit", {
                scheme: "iban",
                value: "DE97485025511669636559",
            })
        ).valid,
        true,
    );

    // ISBN-10 modulo 11, where the check character may be X.
    assert.equal(
        (
            await call(client, "check_digit", {
                scheme: "isbn10",
                value: "080442957X",
            })
        ).valid,
        true,
    );
    assert.deepEqual(
        await call(client, "check_digit", {
            scheme: "isbn10",
            value: "0306406153",
        }),
        { valid: false, expected: "2" },
    );

    assert.equal(
        (
            await call(client, "check_digit", {
                scheme: "isbn13",
                value: "9780306406157",
            })
        ).valid,
        true,
    );
    assert.equal(
        (
            await call(client, "check_digit", {
                scheme: "ean13",
                value: "4006381333931",
            })
        ).valid,
        true,
    );
});

test("check_digit rejects values that are not the shape of their scheme", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        { scheme: "luhn", value: "12a" },
        { scheme: "luhn", value: "4" },
        { scheme: "iban", value: "GB82" },
        { scheme: "iban", value: "1234567890123456" },
        { scheme: "isbn10", value: "030640615" },
        { scheme: "isbn10", value: "0306406152X" },
        { scheme: "isbn13", value: "978030640615" },
        { scheme: "ean13", value: "97803064061579" },
        { scheme: "mod11", value: "123" },
        { scheme: "luhn", value: "" },
    ]) {
        assert.equal(
            (await client.callTool({ name: "check_digit", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("integer_math is exact past the range of a JSON number", async (t) => {
    const client = await clientFor(t);

    // 2**128, which a float would round and a JSON number could not carry.
    assert.equal(
        (
            await call(client, "integer_math", {
                a: "340282366920938463463374607431768211455",
                operator: "add",
                b: "1",
            })
        ).result,
        "340282366920938463463374607431768211456",
    );

    // 2**256, exact in full.
    assert.equal(
        (
            await call(client, "integer_math", {
                a: "2",
                operator: "power",
                b: "256",
            })
        ).result,
        "115792089237316195423570985008687907853269984665640564039457584007913129639936",
    );

    // 100000000000000000000000000000001 % 97, which no mental arithmetic gets right.
    assert.equal(
        (
            await call(client, "integer_math", {
                a: "100000000000000000000000000000001",
                operator: "modulo",
                b: "97",
            })
        ).result,
        "62",
    );
});

test("integer_math truncates toward zero and takes the gcd of signed values", async (t) => {
    const client = await clientFor(t);
    assert.equal(
        (
            await call(client, "integer_math", {
                a: "-7",
                operator: "divide",
                b: "2",
            })
        ).result,
        "-3",
    );
    assert.equal(
        (
            await call(client, "integer_math", {
                a: "-48",
                operator: "gcd",
                b: "18",
            })
        ).result,
        "6",
    );
    assert.equal(
        (
            await call(client, "integer_math", {
                a: "10",
                operator: "subtract",
                b: "25",
            })
        ).result,
        "-15",
    );
});

test("integer_math rejects what is not integer arithmetic", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        { a: "5", operator: "divide", b: "0" },
        { a: "5", operator: "modulo", b: "0" },
        { a: "2", operator: "power", b: "-3" },
        { a: "7.5", operator: "add", b: "1" },
        { a: "1e10", operator: "add", b: "1" },
        { a: "abc", operator: "add", b: "1" },
        { a: "1", operator: "add", b: "" },
        { a: "1", operator: "sqrt", b: "2" },
        // Refused before computing, so the request cannot burn a minute of CPU.
        { a: "2", operator: "power", b: "999999999" },
    ]) {
        assert.equal(
            (await client.callTool({ name: "integer_math", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("CRC-32 matches Node's reference implementation over UTF-8 bytes", async (t) => {
    const client = await clientFor(t);
    for (const text of [
        "123456789",
        "Café — Ω 👋",
        "line one\nline two",
        "a".repeat(4000),
    ]) {
        const bytes = Buffer.from(text, "utf8"),
            expected = crc32(bytes),
            result = await call(client, "checksum_crc32", { text });
        assert.equal(result.bytes, bytes.length);
        assert.equal(result.decimal, expected);
        assert.equal(result.crc32, expected.toString(16).padStart(8, "0"));
    }
    assert.equal(
        (await call(client, "checksum_crc32", { text: "123456789" })).crc32,
        "cbf43926",
    );
    for (const text of ["", "👋".repeat(4001)])
        assert.equal(
            (
                await client.callTool({
                    name: "checksum_crc32",
                    arguments: { text },
                })
            ).isError,
            true,
            text.slice(0, 8) || "empty",
        );
});

test("CRC-32C matches the published Castagnoli check values", async (t) => {
    const client = await clientFor(t);
    for (const [text, expected] of [
        ["123456789", "e3069283"],
        ["The quick brown fox jumps over the lazy dog", "22620404"],
    ])
        assert.equal(
            (await call(client, "checksum_crc32", { text, variant: "crc32c" }))
                .crc32,
            expected,
        );
});

test("id_inspect reads UUID versions, embedded timestamps and ULIDs", async (t) => {
    const client = await clientFor(t);

    const v4 = await call(client, "id_inspect", {
        id: "9F1B1C2D-3A4B-4C5D-8E6F-7A8B9C0D1E2F",
    });
    assert.equal(v4.type, "uuid");
    assert.equal(v4.uuid.version, 4);
    assert.equal(v4.uuid.variant, "RFC 9562");
    assert.equal(v4.uuid.timestamp, undefined);
    assert.equal(v4.normalized, "9f1b1c2d-3a4b-4c5d-8e6f-7a8b9c0d1e2f");

    const v1 = await call(client, "id_inspect", {
        id: "f81d4fae-7dec-11d0-a765-00a0c91e6bf6",
    });
    assert.equal(v1.uuid.version, 1);
    assert.equal(new Date(v1.uuid.timestamp_ms).getUTCFullYear(), 1997);

    // RFC 9562's v6 example: the same instant as v1, reordered so it sorts.
    const rfcV6 = await call(client, "id_inspect", {
        id: "1EC9414C-232A-6B00-B3C8-9E6BDECED846",
    });
    assert.equal(rfcV6.uuid.version, 6);
    assert.equal(rfcV6.uuid.variant, "RFC 9562");
    assert.equal(rfcV6.uuid.timestamp, "2022-02-22T19:22:22.000Z");

    const nil = await call(client, "id_inspect", {
        id: "00000000-0000-0000-0000-000000000000",
    });
    assert.match(nil.uuid.note, /Nil UUID/);

    const milliseconds = Date.parse("2026-11-11T00:00:00Z");
    const hex =
        milliseconds.toString(16).padStart(12, "0") + "7abc8def0123456789ab";
    const v7 = await call(client, "id_inspect", {
        id: hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
    });
    assert.equal(v7.uuid.version, 7);
    assert.equal(v7.uuid.timestamp_ms, milliseconds);
    assert.equal(v7.uuid.timestamp, "2026-11-11T00:00:00.000Z");

    const v6Ticks = (BigInt(milliseconds) + 12219292800000n) * 10000n;
    const v6Hex =
        ((v6Ticks >> 28n) & 0xffffffffn).toString(16).padStart(8, "0") +
        ((v6Ticks >> 12n) & 0xffffn).toString(16).padStart(4, "0") +
        "6" +
        (v6Ticks & 0xfffn).toString(16).padStart(3, "0") +
        "abc8def012345678";
    assert.equal(v6Hex.length, 32);
    const v6 = await call(client, "id_inspect", {
        id: v6Hex.replace(
            /^(.{8})(.{4})(.{4})(.{4})(.{12})$/,
            "$1-$2-$3-$4-$5",
        ),
    });
    assert.equal(v6.uuid.version, 6);
    assert.equal(v6.uuid.timestamp_ms, milliseconds);
    assert.equal(v6.uuid.timestamp, "2026-11-11T00:00:00.000Z");

    const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let encoded = "";
    for (
        let rest = milliseconds;
        encoded.length < 10;
        rest = Math.floor(rest / 32)
    )
        encoded = crockford[rest % 32] + encoded;
    const ulid = await call(client, "id_inspect", {
        id: `${encoded}${"Z".repeat(16)}`.toLowerCase(),
    });
    assert.equal(ulid.type, "ulid");
    assert.equal(ulid.ulid.timestamp_ms, milliseconds);
    assert.equal(ulid.normalized, `${encoded}${"Z".repeat(16)}`);

    assert.equal(
        (await call(client, "id_inspect", { id: "not-an-id" })).type,
        "unknown",
    );
    for (const id of ["", "a".repeat(201)])
        assert.equal(
            (await client.callTool({ name: "id_inspect", arguments: { id } }))
                .isError,
            true,
        );
});

test("id_inspect rejects oversized ULIDs and ignores the version outside the RFC variant", async (t) => {
    const client = await clientFor(t);
    // A first character above 7 would need more than 48 timestamp bits.
    assert.equal(
        (await call(client, "id_inspect", { id: "8ZZZZZZZZZZZZZZZZZZZZZZZZZ" }))
            .type,
        "unknown",
    );
    assert.equal(
        (await call(client, "id_inspect", { id: "7ZZZZZZZZZZZZZZZZZZZZZZZZZ" }))
            .type,
        "ulid",
    );
    // The v1 example with its variant nibble changed to Microsoft (c): no timestamp.
    const guid = await call(client, "id_inspect", {
        id: "f81d4fae-7dec-11d0-c765-00a0c91e6bf6",
    });
    assert.equal(guid.uuid.variant, "Microsoft");
    assert.equal(guid.uuid.timestamp_ms, undefined);
    assert.equal(guid.uuid.timestamp, undefined);
    // Same for v6 and v7 outside the RFC variant.
    for (const id of [
        "1ec9414c-232a-6b00-c3cd-0e2c2c2f8f1b",
        "017f22e2-79b0-7cc3-c8c4-dc0c0c07398f",
    ])
        assert.equal(
            (await call(client, "id_inspect", { id })).uuid.timestamp_ms,
            undefined,
            id,
        );
    // A v1 UUID can predate 1970: tick 0 is the UUID epoch.
    assert.equal(
        (
            await call(client, "id_inspect", {
                id: "00000000-0000-1000-8000-000000000000",
            })
        ).uuid.timestamp,
        "1582-10-15T00:00:00.000Z",
    );
});

test("url_parse splits a URL and decodes repeated query keys", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "url_parse", {
            url: "https://example.com/a/b?q=x%20y&q=z#top",
        }),
        {
            absolute: true,
            scheme: "https",
            host: "example.com",
            port: 443,
            path: "/a/b",
            query: { q: ["x y", "z"] },
            fragment: "top",
        },
    );
});

test("url_parse reports the effective port and strips IPv6 brackets", async (t) => {
    const client = await clientFor(t);

    // An explicit default port and an omitted one describe the same endpoint, so they must
    // not compare as different.
    const omitted = await call(client, "url_parse", {
        url: "https://example.com/",
    });
    const explicit = await call(client, "url_parse", {
        url: "https://example.com:443/",
    });
    assert.deepEqual(omitted, explicit);
    assert.equal(omitted.port, 443);

    assert.equal(
        (await call(client, "url_parse", { url: "https://example.com:8443/" }))
            .port,
        8443,
    );
    assert.equal(
        (await call(client, "url_parse", { url: "ftp://h/" })).port,
        21,
    );

    // Brackets delimit an IPv6 literal, they are not part of the address.
    assert.equal(
        (
            await call(client, "url_parse", {
                url: "http://[2001:db8::1]:8080/p",
            })
        ).host,
        "2001:db8::1",
    );

    // A URL carrying credentials still parses, and the credentials are not echoed back.
    const withCredentials = await call(client, "url_parse", {
        url: "https://user:pw@example.com/x",
    });
    assert.equal(withCredentials.host, "example.com");
    assert.equal(withCredentials.path, "/x");
    assert.equal(JSON.stringify(withCredentials).includes("pw"), false);
});

test("url_parse resolves a relative reference against a base, and refuses without one", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "url_parse", {
            url: "/rel/path?x=1",
            base: "https://example.com/dir/",
        }),
        {
            absolute: false,
            scheme: "https",
            host: "example.com",
            port: 443,
            path: "/rel/path",
            query: { x: ["1"] },
            fragment: "",
        },
    );

    for (const args of [
        { url: "foo" },
        { url: "" },
        { url: "not a url", base: "also not" },
    ]) {
        assert.equal(
            (await client.callTool({ name: "url_parse", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("url_parse ignores a base when the URL is already absolute", async (t) => {
    const client = await clientFor(t);

    // An absolute URL needs no base, so a base that is not a URL must not reject it.
    const withBadBase = await call(client, "url_parse", {
        url: "https://example.com/x",
        base: "not a url",
    });
    assert.equal(withBadBase.absolute, true);
    assert.equal(withBadBase.host, "example.com");
    assert.equal(withBadBase.path, "/x");

    // A valid base cannot change an absolute URL either, and `absolute` still reports
    // which of the two inputs the result came from.
    const withGoodBase = await call(client, "url_parse", {
        url: "https://example.com/x",
        base: "https://elsewhere.test/dir/",
    });
    assert.equal(withGoodBase.absolute, true);
    assert.equal(withGoodBase.host, "example.com");
});

test("url_parse keeps query keys that collide with object properties", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "url_parse", {
        url: "https://example.com/?toString=x&__proto__=y&constructor=z",
    });
    assert.deepEqual(result.query.toString, ["x"]);
    assert.deepEqual(result.query.__proto__, ["y"]);
    assert.deepEqual(result.query.constructor, ["z"]);
    // An unknown scheme named like an object property has no default port.
    assert.equal(
        (await call(client, "url_parse", { url: "constructor:foo" })).port,
        null,
    );
    // Errors do not echo a URL's credentials.
    const failed = await client.callTool({
        name: "url_parse",
        arguments: { url: "https://user:pw@example.com:invalid/" },
    });
    assert.equal(failed.isError, true);
    assert.equal(JSON.stringify(failed.content).includes("pw"), false);
});

test("levenshtein calculates exact edit distance and normalized similarity", async (t) => {
    const client = await clientFor(t);

    // Identical strings
    const same = await call(client, "levenshtein", {
        a: "pollinations",
        b: "pollinations",
    });
    assert.equal(same.distance, 0);
    assert.equal(same.similarity, 1.0);
    assert.equal(same.length_a, 12);
    assert.equal(same.length_b, 12);

    // Both empty strings
    const empty = await call(client, "levenshtein", {
        a: "",
        b: "",
    });
    assert.equal(empty.distance, 0);
    assert.equal(empty.similarity, 1.0);

    // One empty string
    const oneEmpty = await call(client, "levenshtein", {
        a: "hello",
        b: "",
    });
    assert.equal(oneEmpty.distance, 5);
    assert.equal(oneEmpty.similarity, 0.0);

    // Classic edit distance: kitten -> sitting (3 edits)
    const kitten = await call(client, "levenshtein", {
        a: "kitten",
        b: "sitting",
    });
    assert.equal(kitten.distance, 3);
    assert.equal(kitten.similarity, 0.5714);

    // Case sensitivity toggle
    const caseDiff = await call(client, "levenshtein", {
        a: "Pollinations",
        b: "pollinations",
        case_sensitive: true,
    });
    assert.equal(caseDiff.distance, 1);
    assert.equal(caseDiff.similarity, 0.9167);

    const caseInsensitive = await call(client, "levenshtein", {
        a: "Pollinations",
        b: "pollinations",
        case_sensitive: false,
    });
    assert.equal(caseInsensitive.distance, 0);
    assert.equal(caseInsensitive.similarity, 1.0);
});

test("levenshtein rejects input past the string cap", async (t) => {
    const client = await clientFor(t);
    const oversized = "a".repeat(10001);
    const result = await client.callTool({
        name: "levenshtein",
        arguments: { a: oversized, b: "hello" },
    });
    assert.equal(result.isError, true);
});

test("levenshtein counts code points, not UTF-16 units", async (t) => {
    const client = await clientFor(t);
    // Each emoji is two UTF-16 units but one character.
    const result = await call(client, "levenshtein", { a: "a😀b", b: "a😃b" });
    assert.equal(result.distance, 1);
    assert.equal(result.length_a, 3);
    assert.equal(result.length_b, 3);
    assert.equal(result.similarity, 0.6667);
    assert.equal(
        (await call(client, "levenshtein", { a: "😀", b: "" })).distance,
        1,
    );
});

test("transform_encoding round-trips base64, base64url, url, and html", async (t) => {
    const client = await clientFor(t);
    for (const [format, sample, encoded] of [
        ["base64", "Hello, دنیا!", "SGVsbG8sINiv2YbbjNinIQ=="],
        ["base64url", "a+b/c=?", "YStiL2M9Pw"],
        ["url", "a b&c=1", "a%20b%26c%3D1"],
        [
            "html",
            "<tag attr=\"1\">&'2'",
            "&lt;tag attr=&quot;1&quot;&gt;&amp;&#39;2&#39;",
        ],
    ]) {
        const enc = await call(client, "transform_encoding", {
            text: sample,
            format,
            direction: "encode",
        });
        assert.equal(enc.output, encoded);
        const dec = await call(client, "transform_encoding", {
            text: encoded,
            format,
            direction: "decode",
        });
        assert.equal(dec.output, sample);
    }

    assert.equal(
        (
            await client.callTool({
                name: "transform_encoding",
                arguments: {
                    text: "not!valid!b64",
                    format: "base64",
                    direction: "decode",
                },
            })
        ).isError,
        true,
    );
});

test("transform_encoding accepts wrapped base64, reports non-UTF-8 bytes and decodes HTML entities", async (t) => {
    const client = await clientFor(t);
    const decode = (text, format) =>
        call(client, "transform_encoding", {
            text,
            format,
            direction: "decode",
        });
    // MIME and PEM wrap base64 across lines.
    assert.equal(
        (await decode("SGVs\nbG8s\r\n IQ==", "base64")).output,
        "Hello,!",
    );
    // 0xff 0xfe is not UTF-8: the bytes come back as hex, with a note.
    const binary = await decode("//4=", "base64");
    assert.equal(binary.output, "fffe");
    assert.match(binary.note, /not UTF-8/);
    // A leading byte order mark survives decoding.
    assert.equal(
        (await decode("77u/aGVsbG8=", "base64")).output,
        "\uFEFFhello",
    );
    assert.deepEqual(
        await decode(
            "Tom &amp; Jerry &#8212; caf&#xe9; &copy; 3&lt;5 &nbsp;",
            "html",
        ),
        {
            format: "html",
            direction: "decode",
            output: "Tom & Jerry — café © 3<5  ",
            length: 26,
        },
    );
    // Unknown, malformed and out-of-range references stay as written.
    for (const text of [
        "&bogus;",
        "&#1a;",
        "&#x110000;",
        "&#xD800;",
        "&amp",
        "&constructor;",
    ])
        assert.equal((await decode(text, "html")).output, text, text);
});

test("text stats counts characters, words, lines and sentences", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "text_stats", {
            text: "Hello world.\nSecond line! 你好。",
        }),
        {
            characters: 29,
            charactersNoWhitespace: 25,
            words: 5,
            lines: 2,
            sentences: 3,
        },
    );
    assert.deepEqual(await call(client, "text_stats", { text: "" }), {
        characters: 0,
        charactersNoWhitespace: 0,
        words: 0,
        lines: 0,
        sentences: 0,
    });
    assert.equal(
        (
            await client.callTool({
                name: "text_stats",
                arguments: { text: "a".repeat(200001) },
            })
        ).isError,
        true,
    );
});
