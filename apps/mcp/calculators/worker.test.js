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
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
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
                "aspect_ratio",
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
                "summarize_numbers",
                "convert_units",
                "evaluate_expression",
                "factor_integer",
                "modular_power",
                "combinatorics",
                "date_weekday",
                "add_business_days",
                "distance_between",
                "convert_color",
                "inverse_planar_arm",
                "next_rrule_runs",
                "geohash_encode",
                "geohash_decode",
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
test("time conversion keeps Morocco's Ramadan offset between the two 2019 changes", async (t) => {
    const client = await clientFor(t);
    const ramadan = await call(client, "time_convert", {
        time: "2019-05-10T12:00:00Z",
        to_timezones: ["Africa/Casablanca"],
    });
    assert.equal(
        ramadan.zones["Africa/Casablanca"],
        "2019-05-10T12:00:00+00:00[Africa/Casablanca]",
    );
    const after = await call(client, "time_convert", {
        time: "2019-06-10T12:00:00Z",
        to_timezones: ["Africa/Casablanca"],
    });
    assert.equal(
        after.zones["Africa/Casablanca"],
        "2019-06-10T13:00:00+01:00[Africa/Casablanca]",
    );
    assert.equal(
        (
            await call(client, "time_convert", {
                time: "2019-05-10T12:00:00",
                from_timezone: "Africa/Casablanca",
            })
        ).utc,
        "2019-05-10T12:00:00Z",
    );
    assert.equal(
        (
            await client.callTool({
                name: "time_convert",
                arguments: {
                    time: "2019-05-05T02:30:00",
                    from_timezone: "Africa/Casablanca",
                },
            })
        ).isError,
        true,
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
        { start: "2026-01-31", changes: { months: 1, days: -1 } },
    ])
        assert.equal(
            (await client.callTool({ name: "time_math", arguments: args }))
                .isError,
            true,
        );
    const mixedSigns = await client.callTool({
        name: "time_math",
        arguments: {
            start: "2026-01-31",
            changes: { months: 1, days: -1 },
        },
    });
    assert.match(mixedSigns.content[0].text, /same sign/);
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
test("time_math rejects misspelled change units beside a valid unit", async (t) => {
    const client = await clientFor(t);
    const result = await client.callTool({
        name: "time_math",
        arguments: {
            start: "2026-01-01",
            changes: { months: 1, day: 2 },
        },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /day/);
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

    // A half-cent payment (120.60 / 120 months) must round up to 1.01.
    // 1.005 * 100 is stored just below 100.5, so Math.round alone took it down.
    const halfCent = await call(client, "loan_payment", {
        principal: 120.6,
        annual_rate_percent: 0,
        years: 10,
        payments_per_year: 12,
    });
    assert.equal(halfCent.payment, 1.01);
    assert.equal(halfCent.total_paid, 120.6);
    assert.equal(halfCent.total_interest, 0);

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

    // Large totals keep their cents: the exact total is 172165138083.1048...
    const large = await call(client, "loan_payment", {
        principal: 1e11,
        annual_rate_percent: 12,
        years: 10,
    });
    assert.equal(large.total_paid, 172165138083.1);

    // 8.2 × 15 is 123 payments, but binary multiplication yields
    // 122.99999999999999; the period count is still a whole number.
    const oddPeriods = await call(client, "loan_payment", {
        principal: 1000,
        annual_rate_percent: 5,
        years: 8.2,
        payments_per_year: 15,
    });
    assert.equal(oddPeriods.periods, 123);

    // The binary product can also land just above the integer: 16.6 × 15 is
    // 249.00000000000003.
    const oddPeriodsUp = await call(client, "loan_payment", {
        principal: 1000,
        annual_rate_percent: 5,
        years: 16.6,
        payments_per_year: 15,
    });
    assert.equal(oddPeriodsUp.periods, 249);

    // The same rounding must not turn 2.5 payments into 3.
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
        {
            principal: 1000,
            annual_rate_percent: 6,
            years: 1e-300,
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

test("loan payment preserves principal at subnormal interest rates", async (t) => {
    const client = await clientFor(t);
    for (const [principal, payment] of [
        [0.12, 0.01],
        [12.12, 1.01],
        [120.12, 10.01],
        [1000.12, 83.34],
    ]) {
        const result = await call(client, "loan_payment", {
            principal,
            annual_rate_percent: 5e-321,
            years: 1,
            payments_per_year: 12,
        });
        assert.equal(result.payment, payment);
        assert.equal(result.total_paid, principal);
        assert.equal(result.total_interest, 0);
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
    // Frankfurter answers a future day with the latest available rate; that is
    // not the requested day's rate, so both tools must reject it.
    for (const [name, args] of [
        [
            "currency_convert",
            { amount: 1, from: "EUR", to: "USD", date: "2999-01-01" },
        ],
        [
            "currency_rates",
            { base: "EUR", symbols: ["USD"], date: "2999-01-01" },
        ],
    ]) {
        const rejected = await client.callTool({ name, arguments: args });
        assert.equal(rejected.isError, true, name);
        assert.match(rejected.content[0].text, /No ECB rates/);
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

test("check_digit omits expected when the check digit is correct", async (t) => {
    const client = await clientFor(t);
    for (const [scheme, value] of [
        ["isbn10", "080442957X"],
        ["isbn13", "9780306406157"],
        ["ean13", "4006381333931"],
    ]) {
        assert.deepEqual(
            await call(client, "check_digit", { scheme, value }),
            { valid: true, expected: null },
            `${scheme} ${value}`,
        );
    }
    assert.deepEqual(
        await call(client, "check_digit", {
            scheme: "ean13",
            value: "4006381333932",
        }),
        { valid: false, expected: "1" },
        "ean13 4006381333932",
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
            (
                await client.callTool({
                    name: "integer_math",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("integer_math uses the whole digit budget for a power", async (t) => {
    const client = await clientFor(t);
    // 10**50001 has 50002 digits, but counting the base's digits (2) times
    // the exponent overestimates it at 100002 and refused a result that fits.
    const belowCap = await call(client, "integer_math", {
        a: "10",
        operator: "power",
        b: "50001",
    });
    assert.equal(belowCap.result.length, 50002);
    assert.match(belowCap.result, /^1(?:0+)$/);

    // 2**332192 is exactly 100000 digits, the largest accepted result;
    // 2**332193 is one digit over.
    const atCap = await call(client, "integer_math", {
        a: "2",
        operator: "power",
        b: "332192",
    });
    assert.equal(atCap.result.length, 100000);
    const overCap = await client.callTool({
        name: "integer_math",
        arguments: { a: "2", operator: "power", b: "332193" },
    });
    assert.equal(overCap.isError, true);
    assert.match(overCap.content[0].text, /100001 digits/);
});

for (const [label, a, b] of [
    ["positive", "9".repeat(100), "1000"],
    ["negative", "-" + "9".repeat(800), "125"],
]) {
    test(`integer_math checks exact digit cap for ${label} powers`, async (t) => {
        const client = await clientFor(t);
        const exact = (BigInt(a) ** BigInt(b)).toString();
        assert.equal(exact.replace(/^-/, "").length, 100000);
        const result = await call(client, "integer_math", {
            a,
            operator: "power",
            b,
        });
        assert.equal(result.result, exact);
    });
}

test("integer_math still rejects exact powers over the digit cap", async (t) => {
    const client = await clientFor(t);
    const result = await client.callTool({
        name: "integer_math",
        arguments: {
            a: "1" + "0".repeat(99) + "1",
            operator: "power",
            b: "1000",
        },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /100001 digits/);
});

test("summarize_numbers reports quartiles, Tukey outliers and the interpolated median", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "summarize_numbers", {
        numbers: [1, 2, 3, 4, 5, 100],
        percentiles: [10, 90],
    });

    assert.equal(result.count, 6);
    assert.equal(result.sum, 115);
    assert.equal(result.min, 1);
    assert.equal(result.max, 100);
    assert.equal(result.range, 99);
    // Median of an even count is interpolated, not an observed value.
    assert.equal(result.median, 3.5);
    assert.equal(result.quartiles.q1, 2.25);
    assert.equal(result.quartiles.q3, 4.75);
    assert.equal(result.interquartile_range, 2.5);
    // 100 sits above the upper fence of 8.5; nothing else is an outlier.
    assert.equal(result.outliers.upper_fence, 8.5);
    assert.deepEqual(result.outliers.values, [100]);
    assert.equal(result.percentiles[90], 52.5);
});

test("summarize_numbers distinguishes an undefined sample spread from zero", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "summarize_numbers", { numbers: [7] });

    // One value has no sample spread, but its population spread is genuinely zero.
    assert.equal(result.standard_deviation, null);
    assert.equal(result.standard_deviation_population, 0);
    assert.equal(result.median, 7);
    assert.deepEqual(result.outliers.values, []);
});

test("summarize_numbers rejects empty, non-finite and out-of-range input", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        { numbers: [] },
        { numbers: [1, Number.NaN] },
        { numbers: [1, Number.POSITIVE_INFINITY] },
        { numbers: [1], percentiles: [101] },
        // A finite sum can still hide an infinite spread: 1.7e308 - (-1.7e308).
        { numbers: [1.7e308, -1.7e308] },
        // The spread fits, but the Tukey fences 1.5 IQR past the quartiles do not.
        { numbers: [-8e307, -8e307, 8e307, 8e307] },
    ]) {
        assert.equal(
            (
                await client.callTool({
                    name: "summarize_numbers",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("summarize_numbers stays accurate at extreme magnitudes", async (t) => {
    const client = await clientFor(t);

    // Naive summation loses the small term: 1e16 + 1 - 1e16 is 0 without compensation.
    const cancellation = await call(client, "summarize_numbers", {
        numbers: [1e16, 1, -1e16],
    });
    assert.equal(cancellation.sum, 1);

    // Squaring deviations of 1e-300 underflows float64; the spread is still real.
    const tiny = await call(client, "summarize_numbers", {
        numbers: [1e-300, 2e-300],
    });
    assert.equal(tiny.mean, 1.5e-300);
    assert.equal(tiny.standard_deviation, 7.07106781187e-301);
    assert.equal(tiny.standard_deviation_population, 5e-301);

    // A sum that overflows to Infinity would reach the caller as null through JSON,
    // which is indistinguishable from a missing field, so it is rejected instead.
    const result = await client.callTool({
        name: "summarize_numbers",
        arguments: { numbers: [1e308, 1e308] },
    });
    assert.equal(result.isError, true);
});

test("summarize_numbers preserves small spreads around a large offset", async (t) => {
    const client = await clientFor(t);
    for (const offset of [0, 1e16, -1e16]) {
        const result = await call(client, "summarize_numbers", {
            numbers: [offset, offset + 2],
        });
        assert.equal(result.standard_deviation, 1.41421356237);
        assert.equal(result.standard_deviation_population, 1);
        assert.equal(result.variance, 2);
        assert.equal(result.variance_population, 1);
    }
});

test("summarize_numbers reports mode and variance", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "summarize_numbers", {
        numbers: [2, 4, 4, 4, 5, 5, 7, 9],
    });
    assert.deepEqual(result.mode, [4]);
    assert.equal(result.variance_population, 4);
    assert.equal(result.variance, 4.57142857143);
    assert.equal(result.standard_deviation_population, 2);
    // Every value once: no value is more typical than another.
    assert.deepEqual(
        (await call(client, "summarize_numbers", { numbers: [3, 1, 2] })).mode,
        [],
    );
    assert.deepEqual(
        (await call(client, "summarize_numbers", { numbers: [2, 1, 2, 1] }))
            .mode,
        [1, 2],
    );
    const single = await call(client, "summarize_numbers", { numbers: [42] });
    assert.deepEqual(single.mode, [42]);
    assert.equal(single.variance, null);
    assert.equal(single.variance_population, 0);
    // Identical large values have no spread, even where the rounded mean drifts.
    const same = await call(client, "summarize_numbers", {
        numbers: [1e170, 1e170, 1e170, 1e170, 1e170],
    });
    assert.equal(same.variance, 0);
    assert.equal(same.variance_population, 0);
});

test("convert_units is exact where a float would not be", async (t) => {
    const client = await clientFor(t);

    // 100 in is exactly 254 cm. Through a double it lands on 253.99999999999997.
    assert.deepEqual(
        await call(client, "convert_units", {
            value: "100",
            from: "in",
            to: "cm",
        }),
        { result: "254", unit: "cm" },
    );
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "1",
                from: "mi",
                to: "km",
            })
        ).result,
        "1.609344",
    );
    // A cubic metre is exactly 1000 litres, and a stone exactly 14 pounds.
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "1",
                from: "m3",
                to: "l",
            })
        ).result,
        "1000",
    );
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "1",
                from: "st",
                to: "lb",
            })
        ).result,
        "14",
    );
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "1",
                from: "oz",
                to: "g",
            })
        ).result,
        "28.349523125",
    );
});

test("convert_units keeps US and imperial apart and handles affine temperature", async (t) => {
    const client = await clientFor(t);

    // A US gallon is not an imperial gallon: 1 gal_us is 0.8326742 gal_uk.
    assert.equal(
        (
