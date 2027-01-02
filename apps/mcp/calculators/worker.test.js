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
                "currency_convert",
                "currency_list",
                "currency_rates",
                "check_contrast",
                "compare_versions",
                "semver_satisfies",
                "to_fraction",
                "convert_number_base",
                "check_digit",
                "integer_math",
                "allocate_units",
                "loan_payment",
                "diff_text",
                "create_qr",
                "hash_text",
                "inspect_unicode",
                "unicode_normalize",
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
                "iso_week",
                "distance_between",
                "convert_color",
                "inverse_planar_arm",
                "next_rrule_runs",
                "geohash_encode",
                "geohash_decode",
                "checksum_crc32",
                "id_inspect",
                "jwt_inspect",
                "url_parse",
                "url_build",
                "levenshtein",
                "transform_encoding",
                "subtitle_shift",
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
test("subtitle_shift advances SRT cues without reformatting the file", async (t) => {
    const client = await clientFor(t);
    const text =
        "\uFEFF7\r\n00:00:01,250  -->\t00:00:02,000 X1:40\r\n<i>سلام</i>\r\n12:34 on the clock\r\n\r\n9\n01:00:00,000 --> 01:00:03,001\n🎬";
    const result = await call(client, "subtitle_shift", {
        text,
        offset_ms: -1250,
    });
    assert.deepEqual(result, {
        format: "srt",
        cueCount: 2,
        text: "\uFEFF7\r\n00:00:00,000  -->\t00:00:00,750 X1:40\r\n<i>سلام</i>\r\n12:34 on the clock\r\n\r\n9\n00:59:58,750 --> 01:00:01,751\n🎬",
    });
});

test("subtitle_shift preserves dialogue with time-like text on either side of an arrow", async (t) => {
    const client = await clientFor(t);
    const dialogue =
        "1.000 --> Exit\n00:00:02,000 --> Exit\n1.000 --> 00:00:03,000";
    const result = await call(client, "subtitle_shift", {
        text: `00:00:01,000 --> 00:00:04,000\n${dialogue}`,
        offset_ms: 500,
    });
    assert.equal(result.text, `00:00:01,500 --> 00:00:04,500\n${dialogue}`);
});

test("subtitle_shift keeps WebVTT metadata and moves word timestamps with their cue", async (t) => {
    const client = await clientFor(t, true);
    const header = `WEBVTT demo
Kind: captions

STYLE
::cue { color: lime }

REGION
id:top

NOTE Keep <00:01.000>
unchanged

verse 1
`;
    const result = await call(client, "subtitle_shift", {
        text: `${header}59:59.500 --> 01:00:02.000 align:start region:top
<v Ali>Ready <59:59.750>set
<01:00:01.010>go!

23:59:59.999 --> 24:00:03.000
done
`,
        offset_ms: 500,
    });
    assert.deepEqual(result, {
        format: "vtt",
        cueCount: 2,
        text: `${header}01:00:00.000 --> 01:00:02.500 align:start region:top
<v Ali>Ready <01:00:00.250>set
<01:00:01.510>go!

24:00:00.499 --> 24:00:03.500
done
`,
    });
});

test("subtitle_shift rejects invalid input without returning a partial file", async (t) => {
    const client = await clientFor(t);
    const cue = "00:00:01,000 --> 00:00:02,000\nHello";
    for (const args of [
        { text: cue, offset_ms: -1001 },
        { text: cue, offset_ms: 0.5 },
        { text: cue, offset_ms: Number.MAX_SAFE_INTEGER },
        { text: "WEBVTT\n\nNOTE no cues" },
        {
            text: "WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n\nNOTE glued\n00:03.000 --> 00:04.000\nBye",
        },
        {
            text: "WEBVTT\n\n00:00.000 --> 00:01.000\na\n00:02.000 --> 00:03.000 align:start\nb",
        },
        {
            text: "WEBVTT\n00:00.000 --> 00:01.000\na\n\n00:02.000 --> 00:03.000\nb",
        },
        { text: "WEBVTT\n\n00:00.001 --> 00:01.000\n<00:01.000>too late" },
        {
            text: "WEBVTT\n\n00:00.001 --> 00:01.000\n<00:00.200>a\n<00:00.100>b",
        },
        { text: `${cue}\n\n2\n00:00:60,000 --> 00:01:01,000\nWorld` },
        { text: `${cue}\n2\n${cue}` },
        { text: "00:00:01,000 --> 00:00:01,000\nInvalid" },
        { text: "00:00:02,000 --> 00:00:01,000\nBackwards" },
        { text: "00:00:01,000 --> 00:00:01,002oops\nTypo" },
        { text: "WEBVTT\n\n00:00.000 --> 00:00,001\nWrong separator" },
        { text: `${cue}\n\ninvalid` },
        { text: cue + "x".repeat(100000) },
    ]) {
        const result = await client.callTool({
            name: "subtitle_shift",
            arguments: { offset_ms: 0, ...args },
        });
        assert.equal(result.isError, true, args.text.slice(0, 80));
    }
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

test("time_math accepts expanded-year instants it returns", async (t) => {
    const client = await clientFor(t);
    const future = await call(client, "time_math", {
        start: "9999-12-31T23:59:59Z",
        changes: { years: 1 },
    });
    assert.equal(future.result, "+010000-12-31T23:59:59Z");
    assert.equal(
        (
            await call(client, "time_math", {
                start: future.result,
                changes: { days: 1 },
            })
        ).result,
        "+010001-01-01T23:59:59Z",
    );
    const past = await call(client, "time_math", {
        start: "0000-01-01T00:00:00Z",
        changes: { years: -100000 },
    });
    assert.equal(past.result, "-100000-01-01T00:00:00Z");
    assert.equal(
        (
            await call(client, "time_math", {
                start: past.result,
                changes: { days: 1 },
            })
        ).result,
        "-100000-01-02T00:00:00Z",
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
test("unicode_normalize applies NFC/NFKC and reports whether text changed", async (t) => {
    const client = await clientFor(t);
    const nfc = await call(client, "unicode_normalize", {
        text: "e\u0301",
    });
    assert.equal(nfc.form, "NFC");
    assert.equal(nfc.normalized, "é");
    assert.equal(nfc.changed, true);
    assert.equal(nfc.codePointCount, 1);

    const nfkc = await call(client, "unicode_normalize", {
        text: "① Ａ",
        form: "NFKC",
    });
    assert.equal(nfkc.normalized, "1 A");
    assert.equal(nfkc.changed, true);

    const unchanged = await call(client, "unicode_normalize", {
        text: "already plain",
    });
    assert.equal(unchanged.changed, false);

    for (const args of [
        { text: "x", form: "XYZ" },
        { text: "a".repeat(4001) },
    ]) {
        assert.equal(
            (
                await client.callTool({
                    name: "unicode_normalize",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
    }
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
    // Numeric mode holds more than byte mode: 3000 digits fit at medium.
    assert.equal(
        (
            await client.callTool({
                name: "create_qr",
                arguments: { text: "1".repeat(3000) },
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

test("semver_satisfies evaluates ranges and prerelease rules", async (t) => {
    const client = await clientFor(t);
    for (const [version, range, satisfies] of [
        ["1.2.3", "^1.0.0", true],
        ["1.9.9", "^1.0.0", true],
        ["2.0.0", "^1.0.0", false],
        ["2.0.0-alpha", "^1.0.0", false],
        ["0.2.5", "^0.2.3", true],
        ["0.3.0", "^0.2.3", false],
        ["0.0.3", "^0.0.3", true],
        ["0.0.4", "^0.0.3", false],
        ["1.2.9", "~1.2.3", true],
        ["1.3.0", "~1.2.3", false],
        ["1.9.0", "~1", true],
        ["2.0.0", "~1", false],
        ["1.5.0", ">=1.2.0 <2.0.0", true],
        ["2.0.0", ">=1.2.0 <2.0.0", false],
        ["2.0.0", "^1.0.0 || ^2.0.0", true],
        ["3.0.0", "^1.0.0 || ^2.0.0", false],
        ["0.0.1", "*", true],
        ["1.9.9", "1.x", true],
        ["2.0.0", "1.x", false],
        ["1.2.9", "1.2.x", true],
        ["1.3.0", "1.2.x", false],
        ["1.2.3", "1.2.3 - 2.3.4", true],
        ["2.3.4", "1.2.3 - 2.3.4", true],
        ["2.3.5", "1.2.3 - 2.3.4", false],
        ["2.3.9", "1.2 - 2.3", true],
        ["2.4.0", "1.2 - 2.3", false],
        ["1.2.9", ">1.2", false],
        ["1.3.0", ">1.2", true],
        ["1.2.9", "<=1.2", true],
        ["1.3.0", "<=1.2", false],
        ["1.2.3-beta.2", "^1.2.3-beta.1", true],
        ["1.2.4-beta.1", "^1.2.3", false],
        ["1.2.3-alpha.1", ">1.0.0", false],
        ["1.2.4-beta.1", ">=1.2.4-beta.0", true],
        ["1.2.3+build.7", "=1.2.3", true],
        ["1.2.3", "1.2.3", true],
        ["1.2.3", ">1.2.3", false],
    ]) {
        assert.deepEqual(
            await call(client, "semver_satisfies", { version, range }),
            { version, range, satisfies },
            `${version} ${range}`,
        );
    }
    for (const args of [
        { version: "1.2", range: "^1.0.0" },
        { version: "1.2.3", range: "^1.2.3.4" },
        { version: "1.2.3", range: "^" },
        { version: "1.2.3", range: "1.x.3" },
        { version: "1.2.3", range: "1.2.03" },
        { version: "1.2.3", range: "1.2.3 ||" },
    ])
        assert.equal(
            (
                await client.callTool({
                    name: "semver_satisfies",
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

test("allocate_units splits indivisible amounts without losing the remainder", async (t) => {
    const client = await clientFor(t);
    const split = async (total, weights) =>
        (await call(client, "allocate_units", { total, weights })).shares;
    assert.deepEqual(await split(1000, [1, 1, 1]), [334, 333, 333]);
    assert.deepEqual(await split(10, [3, 2, 1]), [5, 3, 2]);
    assert.deepEqual(await split(2, [0, 1, 1, 1]), [0, 1, 1, 0]);
    assert.deepEqual(await split(0, [1, 2]), [0, 0]);

    // The sum and products exceed Number's safe range. The last share
    // has the largest remainder even though it has the smallest weight.
    const max = Number.MAX_SAFE_INTEGER;
    const half = Math.floor(max / 2);
    assert.deepEqual(await split(max, [max, max, 1]), [half, half, 1]);
});

test("allocate_units rejects invalid totals and weights", async (t) => {
    const client = await clientFor(t);
    for (const [total, weights] of [
        [-1, [1, 1]],
        [1.5, [1, 1]],
        [Number.MAX_SAFE_INTEGER + 1, [1, 1]],
        [1, [0, 0]],
        [1, [-1, 2]],
        [1, [1, 0.5]],
        [1, []],
        [1, Array(101).fill(1)],
    ]) {
        const result = await client.callTool({
            name: "allocate_units",
            arguments: { total, weights },
        });
        assert.equal(result.isError, true);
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
            await call(client, "convert_units", {
                value: "1",
                from: "gal_us",
                to: "gal_uk",
            })
        ).result,
        "0.832674184629",
    );

    assert.equal(
        (
            await call(client, "convert_units", {
                value: "0",
                from: "C",
                to: "F",
            })
        ).result,
        "32",
    );
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "100",
                from: "C",
                to: "F",
            })
        ).result,
        "212",
    );
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "32",
                from: "F",
                to: "C",
            })
        ).result,
        "0",
    );
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "0",
                from: "C",
                to: "K",
            })
        ).result,
        "273.15",
    );
    // -40 is the one point where Celsius and Fahrenheit agree.
    assert.equal(
        (
            await call(client, "convert_units", {
                value: "-40",
                from: "C",
                to: "F",
            })
        ).result,
        "-40",
    );
});

test("convert_units rejects units from different categories and bad numbers", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        { value: "1", from: "kg", to: "l" },
        { value: "1", from: "m", to: "C" },
        { value: "1", from: "parsec", to: "m" },
        { value: "1", from: "m", to: "parsec" },
        { value: "abc", from: "m", to: "cm" },
        { value: "1e3", from: "m", to: "cm" },
        { value: "", from: "m", to: "cm" },
        { value: "1.2.3", from: "m", to: "cm" },
        // Unknown even when both sides agree, and no inherited object keys.
        { value: "1", from: "parsec", to: "parsec" },
        { value: "1", from: "toString", to: "m" },
        { value: "1", from: "__proto__", to: "__proto__" },
        // Case-sensitive: "mb" is neither a megabyte nor a megabit.
        { value: "1", from: "mb", to: "B" },
    ]) {
        assert.equal(
            (await client.callTool({ name: "convert_units", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("convert_units covers area, speed and case-sensitive data sizes", async (t) => {
    const client = await clientFor(t);
    const convert = async (value, from, to) =>
        (await call(client, "convert_units", { value, from, to })).result;
    // Binary prefixes stay exact: 1 TiB is 2^40 bytes.
    assert.equal(await convert("1", "TiB", "B"), "1099511627776");
    // kB is a kilobyte, kb a kilobit.
    assert.equal(await convert("1", "kB", "kb"), "8");
    assert.equal(await convert("1", "MB", "Mbit"), "8");
    assert.equal(await convert("1", "GiB", "MB"), "1073.741824");
    assert.equal(await convert("36", "km/h", "m/s"), "10");
    assert.equal(await convert("1", "kn", "km/h"), "1.852");
    assert.equal(await convert("60", "mph", "km/h"), "96.56064");
    assert.equal(await convert("1", "acre", "m2"), "4046.8564224");
    // Results carry 12 significant digits.
    assert.equal(await convert("1", "mi2", "ha"), "258.998811034");
    assert.equal(await convert("1", "ft2", "in2"), "144");
    // Spelled-out aliases resolve to the case-sensitive symbols.
    assert.equal(await convert("36", "kph", "m/s"), "10");
    assert.equal(await convert("1", "hectares", "m2"), "10000");
    assert.equal(await convert("1", "GiB", "bytes"), "1073741824");
    assert.equal(await convert("1", "gigabits", "MB"), "125");
});

test("evaluate_expression is exact where a float would drift", async (t) => {
    const client = await clientFor(t);
    // 0.1 + 0.2 is 0.30000000000000004 in Number, and 0.3 here.
    assert.deepEqual(
        await call(client, "evaluate_expression", {
            expression: "0.1 + 0.2",
        }),
        { expression: "0.1 + 0.2", value: "0.3", exact: true },
    );
    // Above 2^53 Number loses the last digit; BigInt keeps it.
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "9007199254740993 + 1",
            })
        ).value,
        "9007199254740994",
    );
    // Tabs and newlines separate tokens the same way spaces do.
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "1\t+\n2",
            })
        ).value,
        "3",
    );
    // Precedence, unary signs and parentheses.
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "-2 + 3 * (4 - 1)",
            })
        ).value,
        "7",
    );
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "1e3 - 0.25",
            })
        ).value,
        "999.75",
    );
    // A non-terminating result is rounded to the requested places and carries
    // the exact fraction alongside.
    assert.deepEqual(
        await call(client, "evaluate_expression", {
            expression: "1 / 3",
            digits: 4,
        }),
        {
            expression: "1 / 3",
            value: "0.3333",
            exact: false,
            fraction: "1/3",
        },
    );
    // Half away from zero, not banker's rounding.
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "2 / 3",
                digits: 2,
            })
        ).value,
        "0.67",
    );
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "-2 / 3",
                digits: 2,
            })
        ).value,
        "-0.67",
    );
    // digits: 0 gives a bare integer.
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "10 / 4",
                digits: 0,
            })
        ).value,
        "3",
    );
    // The sign survives a value under one unit at the printed precision.
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "-2/3",
                digits: 0,
            })
        ).value,
        "-1",
    );
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "-0.006",
                digits: 2,
            })
        ).value,
        "-0.01",
    );
    // A value smaller than the printed precision is not "-0".
    assert.equal(
        (
            await call(client, "evaluate_expression", {
                expression: "0 - 1 / 1000",
                digits: 2,
            })
        ).value,
        "0",
    );
});

test("evaluate_expression rejects malformed expressions and division by zero", async (t) => {
    const client = await clientFor(t);
    for (const expression of [
        "",
        "1 +",
        "+",
        "()",
        "1 2",
        "2(3)",
        "1 / 0",
        "1 / (2 - 2)",
        "1 $ 2",
        "1..2",
        "1e999",
        "(((((((((((((((((((((1)))))))))))))))))))))",
        "1 + 2)",
    ]) {
        const result = await client.callTool({
            name: "evaluate_expression",
            arguments: { expression },
        });
        assert.equal(result.isError, true, JSON.stringify(expression));
    }
});

test("factor_integer factors exactly and rejects non-integers", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(await call(client, "factor_integer", { value: "360" }), {
        factors: [
            { prime: "2", exponent: 3 },
            { prime: "3", exponent: 2 },
            { prime: "5", exponent: 1 },
        ],
    });
    assert.deepEqual(await call(client, "factor_integer", { value: "97" }), {
        factors: [{ prime: "97", exponent: 1 }],
    });
    // Fermat's fifth number is prime to a trial division of small primes but splits
    // into two large ones, so it is the case a sieve alone would get wrong.
    assert.deepEqual(
        await call(client, "factor_integer", { value: "4294967297" }),
        {
            factors: [
                { prime: "641", exponent: 1 },
                { prime: "6700417", exponent: 1 },
            ],
        },
    );
    // Both factors sit above the trial-division bound, so Pollard's rho has to find them.
    assert.deepEqual(
        await call(client, "factor_integer", { value: "10002200057" }),
        {
            factors: [
                { prime: "100003", exponent: 1 },
                { prime: "100019", exponent: 1 },
            ],
        },
    );
    // The hardest accepted shape: 20 digits split into two 10-digit primes.
    assert.deepEqual(
        await call(client, "factor_integer", { value: "99999999100000001881" }),
        {
            factors: [
                { prime: "9999999943", exponent: 1 },
                { prime: "9999999967", exponent: 1 },
            ],
        },
    );
    // A 20-digit input: the factors have to multiply back to it, or a digit was lost.
    const large = await call(client, "factor_integer", {
        value: "12345678901234567890",
    });
    assert.equal(
        large.factors.reduce(
            (total, { prime, exponent }) =>
                total * BigInt(prime) ** BigInt(exponent),
            1n,
        ),
        12345678901234567890n,
    );
    // More than 20 digits is refused.
    for (const value of ["1", "0", "abc", "-5", "+7", "123456789012345678901"])
        assert.equal(
            (
                await client.callTool({
                    name: "factor_integer",
                    arguments: { value },
                })
            ).isError,
            true,
            `${value} should be rejected`,
        );
});

test("modular_power keeps huge exponents exact and rejects bad moduli", async (t) => {
    const client = await clientFor(t);
    // The classical worked example: 4 ** 13 is 67108864, which is 445 modulo 497.
    assert.deepEqual(
        await call(client, "modular_power", {
            base: "4",
            exponent: "13",
            modulus: "497",
        }),
        { result: "445" },
    );
    assert.deepEqual(
        await call(client, "modular_power", {
            base: "2",
            exponent: "10",
            modulus: "1000",
        }),
        { result: "24" },
    );
    // Computing the power first would need a billion digits, so this pins the
    // square-and-multiply path rather than plain exponentiation.
    assert.deepEqual(
        await call(client, "modular_power", {
            base: "123456789",
            exponent: "987654321",
            modulus: "1000000007",
        }),
        { result: "652541198" },
    );
    // Anything modulo 1 is 0, including the empty product of exponent 0.
    assert.deepEqual(
        await call(client, "modular_power", {
            base: "5",
            exponent: "0",
            modulus: "1",
        }),
        { result: "0" },
    );
    assert.deepEqual(
        await call(client, "modular_power", {
            base: "5",
            exponent: "0",
            modulus: "7",
        }),
        { result: "1" },
    );
    // A negative base is reduced into 0..modulus-1, so -8 modulo 5 is 2, not -3.
    assert.deepEqual(
        await call(client, "modular_power", {
            base: "-2",
            exponent: "3",
            modulus: "5",
        }),
        { result: "2" },
    );
    for (const args of [
        { base: "2", exponent: "3", modulus: "0" },
        { base: "2", exponent: "-1", modulus: "5" },
        { base: "2.5", exponent: "3", modulus: "5" },
        { base: "2", exponent: "3", modulus: "abc" },
        // Over the 1000-digit cap that keeps one call inside the CPU budget.
        { base: "2", exponent: "9".repeat(1001), modulus: "7" },
        { base: "2", exponent: "3", modulus: "9".repeat(1001) },
    ])
        assert.equal(
            (await client.callTool({ name: "modular_power", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
});

test("combinatorics is exact past the range of a double", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "combinatorics", { operation: "factorial", n: "0" }),
        { result: "1" },
    );
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "factorial",
            n: "20",
        }),
        { result: "2432902008176640000" },
    );
    // 100! is carried to the last digit; a double loses everything past the 16th.
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "factorial",
            n: "100",
        }),
        {
            result: "93326215443944152681699238856266700490715968264381621468592963895217599993229915608941463976156518286253697920827223758251185210916864000000000000000000000000",
        },
    );
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "combinations",
            n: "52",
            k: "5",
        }),
        { result: "2598960" },
    );
    // The symmetry C(n, k) = C(n, n-k) has to give the same number both ways.
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "combinations",
            n: "100",
            k: "50",
        }),
        { result: "100891344545564193334812497256" },
    );
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "combinations",
            n: "52",
            k: "47",
        }),
        { result: "2598960" },
    );
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "permutations",
            n: "10",
            k: "3",
        }),
        { result: "720" },
    );
    // Selecting more than there is returns 0 rather than an error.
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "combinations",
            n: "5",
            k: "9",
        }),
        { result: "0" },
    );
    // Repeats allowed: 2 scoops from 5 flavours is C(6, 2), and with repetition k may
    // exceed n.
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "combinations_with_replacement",
            n: "5",
            k: "2",
        }),
        { result: "15" },
    );
    assert.deepEqual(
        await call(client, "combinatorics", {
            operation: "combinations_with_replacement",
            n: "2",
            k: "5",
        }),
        { result: "6" },
    );
    for (const args of [
        { operation: "combinations", n: "5" },
        { operation: "factorial", n: "10001" },
        { operation: "factorial", n: "-1" },
        { operation: "permutations", n: "5", k: "2.5" },
    ])
        assert.equal(
            (await client.callTool({ name: "combinatorics", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
});

test("integer_math bitwise operators are exact past the width of a machine word", async (t) => {
    const client = await clientFor(t);
    const math = async (a, operator, b) =>
        (await call(client, "integer_math", { a, operator, b })).result;
    // 2**128 - 1 AND its low byte.
    assert.equal(
        await math("340282366920938463463374607431768211455", "and", "255"),
        "255",
    );
    assert.equal(await math("240", "or", "15"), "255");
    assert.equal(await math("255", "xor", "15"), "240");
    // Infinite two's complement: -1 has every bit set.
    assert.equal(await math("-1", "and", "1234"), "1234");
    assert.equal(
        await math("1", "shift_left", "128"),
        "340282366920938463463374607431768211456",
    );
    // An arithmetic right shift rounds toward negative infinity, like BigInt.
    assert.equal(await math("-7", "shift_right", "1"), "-4");
    for (const args of [
        { a: "5", operator: "shift_left", b: "-1" },
        { a: "5", operator: "shift_left", b: "100001" },
        { a: "5", operator: "shift_right", b: "100001" },
        { a: "7.5", operator: "or", b: "1" },
        { a: "1", operator: "not", b: "1" },
    ])
        assert.equal(
            (await client.callTool({ name: "integer_math", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
});

test("weekdays and business days come from the calendar, not the clock", async (t) => {
    const client = await clientFor(t);
    for (const [date, weekday, dayOfWeek] of [
        ["2026-09-19", "Saturday", 6],
        ["2026-09-17", "Thursday", 4],
        ["1900-01-01", "Monday", 1],
        ["2000-01-01", "Saturday", 6],
        ["2024-02-29", "Thursday", 4],
        ["2026-12-25", "Friday", 5],
    ])
        assert.deepEqual(
            await call(client, "date_weekday", { date }),
            { weekday, iso: date, dayOfWeek },
            date,
        );
    assert.deepEqual(
        (
            await call(client, "add_business_days", {
                from: "2026-09-17",
                days: 5,
            })
        ).dates,
        ["2026-09-18", "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24"],
    );
    assert.deepEqual(
        (
            await call(client, "add_business_days", {
                from: "2026-09-18",
                days: 2,
            })
        ).dates,
        ["2026-09-21", "2026-09-22"],
    );
    assert.deepEqual(
        (
            await call(client, "add_business_days", {
                from: "2026-12-31",
                days: 1,
            })
        ).dates,
        ["2027-01-01"],
    );
    for (const date of ["2026-02-29", "2026-13-01", "2026-04-31"])
        assert.equal(
            (
                await client.callTool({
                    name: "date_weekday",
                    arguments: { date },
                })
            ).isError,
            true,
            date,
        );
    for (const args of [
        { from: "2026-02-29", days: 1 },
        { from: "2026-9-17", days: 1 },
        { from: "2026-09-17", days: 0 },
        { from: "9999-12-31", days: 1 },
    ])
        assert.equal(
            (
                await client.callTool({
                    name: "add_business_days",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
});

test("iso_week follows ISO week-year boundaries", async (t) => {
    const client = await clientFor(t);
    for (const [date, weekYear, week, dayOfWeek, isoWeekDate] of [
        ["2026-01-01", 2026, 1, 4, "2026-W01-4"],
        ["2019-12-30", 2020, 1, 1, "2020-W01-1"],
        ["2020-12-31", 2020, 53, 4, "2020-W53-4"],
        ["2021-01-01", 2020, 53, 5, "2020-W53-5"],
        ["2026-12-31", 2026, 53, 4, "2026-W53-4"],
        ["2027-01-01", 2026, 53, 5, "2026-W53-5"],
        ["0999-06-15", 999, 24, 6, "0999-W24-6"],
        ["0000-01-01", -1, 52, 6, "-0001-W52-6"],
        ["0000-01-02", -1, 52, 7, "-0001-W52-7"],
    ])
        assert.deepEqual(
            await call(client, "iso_week", { date }),
            {
                iso: date,
                isoWeekDate,
                weekYear,
                week,
                dayOfWeek,
            },
            date,
        );
    for (const date of ["2026-02-29", "2026-13-01", "2026-4-01"])
        assert.equal(
            (
                await client.callTool({
                    name: "iso_week",
                    arguments: { date },
                })
            ).isError,
            true,
            date,
        );
});

test("add_business_days takes custom weekends, holidays and a count-until mode", async (t) => {
    const client = await clientFor(t);
    // 2026-01-01 is a Thursday. The holiday on Friday 2 January is skipped.
    assert.deepEqual(
        (
            await call(client, "add_business_days", {
                from: "2026-01-01",
                days: 2,
                holidays: ["2026-01-02"],
            })
        ).dates,
        ["2026-01-05", "2026-01-06"],
    );
    // A Friday-Saturday weekend makes Sunday a working day.
    assert.deepEqual(
        (
            await call(client, "add_business_days", {
                from: "2026-01-01",
                days: 2,
                weekend: ["fri", "sat"],
            })
        ).dates,
        ["2026-01-04", "2026-01-05"],
    );
    // (Thu 1 Jan, Fri 9 Jan]: six weekdays, minus the Tuesday holiday. The
    // Saturday holiday is a weekend day already, and a repeat counts once.
    assert.deepEqual(
        await call(client, "add_business_days", {
            from: "2026-01-01",
            until: "2026-01-09",
            holidays: ["2026-01-06", "2026-01-06", "2026-01-03", "2026-01-01"],
        }),
        { business_days: 5 },
    );
    assert.deepEqual(
        await call(client, "add_business_days", {
            from: "2026-01-05",
            until: "2026-01-05",
        }),
        { business_days: 0 },
    );
    // 2024 has 262 weekdays; Monday 1 January itself is excluded.
    assert.deepEqual(
        await call(client, "add_business_days", {
            from: "2024-01-01",
            until: "2024-12-31",
        }),
        { business_days: 261 },
    );
    for (const args of [
        { from: "2026-01-01" },
        { from: "2026-01-01", days: 1, until: "2026-01-09" },
        { from: "2026-01-09", until: "2026-01-01" },
        {
            from: "2026-01-01",
            days: 1,
            weekend: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
        },
        { from: "2026-01-01", days: 1, holidays: ["2026-02-30"] },
    ])
        assert.equal(
            (
                await client.callTool({
                    name: "add_business_days",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
});

test("distance_between returns kilometres, bearing and the midpoint", async (t) => {
    const c = await clientFor(t);
    const data = await call(c, "distance_between", {
        from_latitude: 55.7558,
        from_longitude: 37.6173,
        to_latitude: 59.9343,
        to_longitude: 30.3351,
    });
    assert.equal(data.kilometers, 633.021);
    assert.equal(data.miles, 393.341);
    assert.equal(data.nautical_miles, 341.804);
    assert.equal(data.initial_bearing_degrees, 320.2);
    assert.equal(data.compass, "NW");
    assert.ok(
        data.midpoint.latitude > 57 && data.midpoint.latitude < 59,
        JSON.stringify(data.midpoint),
    );
    assert.ok(
        data.midpoint.longitude > 33 && data.midpoint.longitude < 35,
        JSON.stringify(data.midpoint),
    );
});

test("distance_between wraps a rounded north bearing back to zero", async (t) => {
    const c = await clientFor(t);
    const points = {
        from_latitude: 0,
        from_longitude: 0,
        to_latitude: 1,
    };
    for (const [longitude, bearing] of [
        [-0.0005, 0],
        [0.0005, 0],
        [-0.002, 359.9],
    ]) {
        const data = await call(c, "distance_between", {
            ...points,
            to_longitude: longitude,
        });
        assert.equal(data.initial_bearing_degrees, bearing);
        assert.equal(data.compass, "N");
    }
});

test("distance_between follows the shortest path across the antimeridian", async (t) => {
    const c = await clientFor(t);
    const data = await call(c, "distance_between", {
        from_latitude: 0,
        from_longitude: 170,
        to_latitude: 0,
        to_longitude: -170,
    });
    assert.equal(data.kilometers, 2223.902);
    assert.equal(data.initial_bearing_degrees, 90);
    assert.equal(data.compass, "E");
    assert.equal(data.midpoint.latitude, 0);
    assert.equal(Math.abs(data.midpoint.longitude), 180);
});

test("distance_between leaves out the direction for antipodal points", async (t) => {
    const c = await clientFor(t);
    const data = await call(c, "distance_between", {
        from_latitude: 0,
        from_longitude: 0,
        to_latitude: 0,
        to_longitude: 180,
    });
    assert.equal(data.kilometers, 20015.114);
    assert.equal(data.initial_bearing_degrees, null);
    assert.equal(data.compass, null);
    assert.equal(data.midpoint, null);

    const tilted = await call(c, "distance_between", {
        from_latitude: 10,
        from_longitude: 20,
        to_latitude: -10,
        to_longitude: -160,
    });
    assert.equal(tilted.initial_bearing_degrees, null);
    assert.equal(tilted.compass, null);
    assert.equal(tilted.midpoint, null);
});

test("distance_between returns zero for the same point and rejects bad latitudes", async (t) => {
    const c = await clientFor(t);
    const data = await call(c, "distance_between", {
        from_latitude: 10,
        from_longitude: 20,
        to_latitude: 10,
        to_longitude: 20,
    });
    assert.equal(data.kilometers, 0);
    assert.equal(data.initial_bearing_degrees, 0);
    assert.equal(data.compass, "N");

    const invalid = await c.callTool({
        name: "distance_between",
        arguments: {
            from_latitude: 95,
            from_longitude: 20,
            to_latitude: 10,
            to_longitude: 20,
        },
    });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /latitude|90/i);
});

test("distance_between treats equivalent spherical coordinates as the same point", async (t) => {
    const c = await clientFor(t);
    for (const [latitude, from, to] of [
        [0, 180, -180],
        [45, -180, 180],
        [90, 0, 120],
        [-90, 120, -40],
    ]) {
        const data = await call(c, "distance_between", {
            from_latitude: latitude,
            from_longitude: from,
            to_latitude: latitude,
            to_longitude: to,
        });
        assert.equal(data.kilometers, 0);
        assert.equal(data.initial_bearing_degrees, 0);
        assert.equal(data.compass, "N");
    }
});

test("color conversion round-trips hex, RGB and HSL", async (t) => {
    const client = await clientFor(t);
    const red = await call(client, "convert_color", { color: "#f00" });
    assert.equal(red.hex, "#ff0000");
    assert.deepEqual(red.rgb, { r: 255, g: 0, b: 0 });
    assert.deepEqual(red.hsl, { h: 0, s: 100, l: 50 });

    const almostRed = await call(client, "convert_color", { color: "#ff0001" });
    assert.equal(almostRed.hsl.h, 0);

    const green = await call(client, "convert_color", { color: "#00ff00" });
    assert.deepEqual(green.hsl, { h: 120, s: 100, l: 50 });

    const blue = await call(client, "convert_color", {
        color: "rgb(0, 128, 255)",
    });
    assert.equal(blue.hex, "#0080ff");
    assert.deepEqual(blue.hsl, { h: 210, s: 100, l: 50 });

    const darkGreen = await call(client, "convert_color", {
        color: "hsl(120, 100%, 25%)",
    });
    assert.equal(darkGreen.hex, "#008000");
    assert.deepEqual(darkGreen.rgb, { r: 0, g: 128, b: 0 });
    assert.deepEqual(darkGreen.hsl, { h: 120, s: 100, l: 25 });

    assert.equal(
        (await call(client, "convert_color", { color: "hsl(360, 100%, 50%)" }))
            .hex,
        "#ff0000",
    );
    assert.equal(
        (await call(client, "convert_color", { color: "  #AbCdEf " })).hex,
        "#abcdef",
    );
    assert.equal(
        (await call(client, "convert_color", { color: "hsl(-120, 100%, 50%)" }))
            .hex,
        "#0000ff",
    );

    for (const color of [
        "hsl(180deg, 100%, 50%)",
        "hsl(200grad, 100%, 50%)",
        "hsl(.5turn, 100%, 50%)",
        "hsl(3.141592653589793rad, 100%, 50%)",
    ]) {
        assert.equal(
            (await call(client, "convert_color", { color })).hex,
            "#00ffff",
            color,
        );
    }

    for (const color of [
        "#12",
        "#fffff",
        "rgb(256, 0, 0)",
        "rgb(0, 0)",
        "hsl(0, 101%, 50%)",
        "hsl(0, 50%, 101%)",
        "hsl(180px, 100%, 50%)",
        "blue",
    ]) {
        assert.equal(
            (
                await client.callTool({
                    name: "convert_color",
                    arguments: { color },
                })
            ).isError,
            true,
            color,
        );
    }
});

test("inverse_planar_arm returns both reachable configurations and reports unreachable targets", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "inverse_planar_arm", {
        x: 1,
        y: 1,
        link1: 1,
        link2: 1,
    });
    assert.equal(result.solutions.length, 2);
    for (const { joint1_radians: a, joint2_radians: b } of result.solutions) {
        assert.ok(Math.abs(Math.cos(a) + Math.cos(a + b) - 1) < 1e-10);
        assert.ok(Math.abs(Math.sin(a) + Math.sin(a + b) - 1) < 1e-10);
    }
    assert.equal(
        (
            await call(client, "inverse_planar_arm", {
                x: 3,
                y: 0,
                link1: 1,
                link2: 1,
            })
        ).reachable,
        false,
    );
    assert.equal(
        (
            await call(client, "inverse_planar_arm", {
                x: 0,
                y: 0,
                link1: 1,
                link2: 1,
            })
        ).singular,
        true,
    );
    assert.equal(
        (
            await call(client, "inverse_planar_arm", {
                x: 1e13,
                y: 0,
                link1: 1,
                link2: 1,
            })
        ).reachable,
        false,
    );
    const nearFold = await call(client, "inverse_planar_arm", {
        x: 1e-8,
        y: 0,
        link1: 1,
        link2: 1,
    });
    assert.equal(nearFold.solutions.length, 2);
    for (const { joint1_radians: a, joint2_radians: b } of nearFold.solutions) {
        assert.ok(Math.abs(Math.cos(a) + Math.cos(a + b) - 1e-8) < 1e-14);
        assert.ok(Math.abs(Math.sin(a) + Math.sin(a + b)) < 1e-14);
    }
});

test("next_rrule_runs evaluates DAILY, WEEKLY (with WKST), MONTHLY and YEARLY rules", async (t) => {
    const client = await clientFor(t);

    const daily = await call(client, "next_rrule_runs", {
        rrule: "RRULE:FREQ=DAILY;INTERVAL=3",
        dtstart: "2026-01-01T09:00:00",
        count: 4,
    });
    assert.deepEqual(
        daily.runs.map((r) => r.utc),
        [
            "2026-01-01T09:00:00Z",
            "2026-01-04T09:00:00Z",
            "2026-01-07T09:00:00Z",
            "2026-01-10T09:00:00Z",
        ],
    );
    assert.equal(daily.truncated, false);
    assert.equal(typeof daily.runs[0].unixMillis, "number");

    // WKST changes which days fall in the same bi-weekly bucket.
    const wkstMo = await call(client, "next_rrule_runs", {
        rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,SA;WKST=MO",
        dtstart: "2026-01-03T10:00:00",
        count: 4,
    });
    assert.deepEqual(
        wkstMo.runs.map((r) => r.utc),
        [
            "2026-01-03T10:00:00Z",
            "2026-01-04T10:00:00Z",
            "2026-01-17T10:00:00Z",
            "2026-01-18T10:00:00Z",
        ],
    );
    const wkstSu = await call(client, "next_rrule_runs", {
        rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,SA;WKST=SU",
        dtstart: "2026-01-03T10:00:00",
        count: 4,
    });
    assert.deepEqual(
        wkstSu.runs.map((r) => r.utc),
        [
            "2026-01-03T10:00:00Z",
            "2026-01-11T10:00:00Z",
            "2026-01-17T10:00:00Z",
            "2026-01-25T10:00:00Z",
        ],
    );

    // MONTHLY with positive and negative BYDAY ordinals.
    const secondMon = await call(client, "next_rrule_runs", {
        rrule: "FREQ=MONTHLY;BYDAY=2MO",
        dtstart: "2026-01-01T08:30:00",
        count: 3,
    });
    assert.deepEqual(
        secondMon.runs.map((r) => r.utc),
        [
            "2026-01-12T08:30:00Z",
            "2026-02-09T08:30:00Z",
            "2026-03-09T08:30:00Z",
        ],
    );
    const lastFri = await call(client, "next_rrule_runs", {
        rrule: "FREQ=MONTHLY;BYDAY=-1FR",
        dtstart: "2026-01-01T17:00:00",
        count: 3,
    });
    assert.deepEqual(
        lastFri.runs.map((r) => r.utc),
        [
            "2026-01-30T17:00:00Z",
            "2026-02-27T17:00:00Z",
            "2026-03-27T17:00:00Z",
        ],
    );

    // MONTHLY with BYMONTHDAY=31 skips Feb and Apr; BYMONTHDAY=-1 hits month end.
    const day31 = await call(client, "next_rrule_runs", {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=31",
        dtstart: "2026-01-01T00:00:00",
        count: 4,
    });
    assert.deepEqual(
        day31.runs.map((r) => r.utc),
        [
            "2026-01-31T00:00:00Z",
            "2026-03-31T00:00:00Z",
            "2026-05-31T00:00:00Z",
            "2026-07-31T00:00:00Z",
        ],
    );
    const lastDay = await call(client, "next_rrule_runs", {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=-1",
        dtstart: "2024-01-01T00:00:00",
        count: 4,
    });
    assert.deepEqual(
        lastDay.runs.map((r) => r.utc),
        [
            "2024-01-31T00:00:00Z",
            "2024-02-29T00:00:00Z",
            "2024-03-31T00:00:00Z",
            "2024-04-30T00:00:00Z",
        ],
    );

    // YEARLY with BYMONTH + BYDAY (4th Thursday of November).
    const thanksgiving = await call(client, "next_rrule_runs", {
        rrule: "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH",
        dtstart: "2026-01-01T12:00:00",
        count: 3,
    });
    assert.deepEqual(
        thanksgiving.runs.map((r) => r.utc),
        [
            "2026-11-26T12:00:00Z",
            "2027-11-25T12:00:00Z",
            "2028-11-23T12:00:00Z",
        ],
    );
});

test("next_rrule_runs handles COUNT, UNTIL, after, exdates, DST and bounded impossible rules", {
    timeout: 10000,
}, async (t) => {
    const client = await clientFor(t);

    // COUNT caps occurrences; EXDATE removes from the COUNT set without extending it.
    const withCountAndExdate = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY;COUNT=4",
        dtstart: "2026-05-01T09:00:00",
        exdates: ["2026-05-02", "2026-05-04T09:00:00Z"],
        count: 10,
    });
    assert.deepEqual(
        withCountAndExdate.runs.map((r) => r.utc),
        ["2026-05-01T09:00:00Z", "2026-05-03T09:00:00Z"],
    );
    assert.equal(withCountAndExdate.truncated, false);

    // UNTIL in compact UTC and exclusive after bound.
    const withUntilAndAfter = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY;UNTIL=20260505T090000Z",
        dtstart: "2026-05-01T09:00:00Z",
        after: "2026-05-02T09:00:00Z",
        count: 10,
    });
    assert.deepEqual(
        withUntilAndAfter.runs.map((r) => r.utc),
        [
            "2026-05-03T09:00:00Z",
            "2026-05-04T09:00:00Z",
            "2026-05-05T09:00:00Z",
        ],
    );
    assert.equal(withUntilAndAfter.truncated, false);

    // UNTIL ends a sparse rule before the safety horizon, so it is not truncated.
    const untilEndsSparse = await call(client, "next_rrule_runs", {
        rrule: "FREQ=YEARLY;INTERVAL=500;UNTIL=20271231",
        dtstart: "2026-01-01T00:00:00Z",
    });
    assert.deepEqual(
        untilEndsSparse.runs.map((r) => r.utc),
        ["2026-01-01T00:00:00Z"],
    );
    assert.equal(untilEndsSparse.truncated, false);

    // UNTIL past the safety horizon still reports the horizon as truncated.
    const horizonSparse = await call(client, "next_rrule_runs", {
        rrule: "FREQ=YEARLY;INTERVAL=500;UNTIL=30001231",
        dtstart: "2026-01-01T00:00:00Z",
    });
    assert.deepEqual(
        horizonSparse.runs.map((r) => r.utc),
        ["2026-01-01T00:00:00Z"],
    );
    assert.equal(horizonSparse.truncated, true);

    // DST spring-forward in Europe/Berlin (2026-03-29): local wall-clock stays 09:00, UTC shifts +01:00 -> +02:00.
    const dst = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY",
        dtstart: "2026-03-28T09:00:00",
        timezone: "Europe/Berlin",
        count: 3,
    });
    assert.deepEqual(
        dst.runs.map((r) => r.local),
        [
            "2026-03-28T09:00:00+01:00[Europe/Berlin]",
            "2026-03-29T09:00:00+02:00[Europe/Berlin]",
            "2026-03-30T09:00:00+02:00[Europe/Berlin]",
        ],
    );
    assert.deepEqual(
        dst.runs.map((r) => r.utc),
        [
            "2026-03-28T08:00:00Z",
            "2026-03-29T07:00:00Z",
            "2026-03-30T07:00:00Z",
        ],
    );

    // DST gap time (02:30 on 2026-03-29 in Europe/Berlin) resolves via compatible disambiguation.
    const dstGap = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY",
        dtstart: "2026-03-28T02:30:00",
        timezone: "Europe/Berlin",
        count: 2,
    });
    assert.equal(
        dstGap.runs[1].local,
        "2026-03-29T03:30:00+02:00[Europe/Berlin]",
    );

    // Impossible calendar recurrence terminates within the bounded horizon.
    const feb30 = await call(client, "next_rrule_runs", {
        rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
        dtstart: "2026-01-01T00:00:00",
        count: 5,
    });
    assert.deepEqual(feb30.runs, []);
    assert.equal(feb30.truncated, true);
});

test("next_rrule_runs rejects invalid rules, zones and impossible dates", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        {
            rrule: "FREQ=DAILY;COUNT=5;UNTIL=20261231T000000Z",
            dtstart: "2026-01-01",
        },
        { rrule: "FREQ=DAILY;BYSETPOS=1", dtstart: "2026-01-01" },
        { rrule: "FREQ=DAILY;UNKNOWN=1", dtstart: "2026-01-01" },
        { rrule: "FREQ=HOURLY", dtstart: "2026-01-01" },
        { rrule: "INTERVAL=2", dtstart: "2026-01-01" },
        { rrule: "FREQ=WEEKLY;BYDAY=2MO", dtstart: "2026-01-01" },
        { rrule: "FREQ=WEEKLY;BYMONTHDAY=15", dtstart: "2026-01-01" },
        { rrule: "FREQ=MONTHLY;BYMONTHDAY=0", dtstart: "2026-01-01" },
        { rrule: "FREQ=DAILY", dtstart: "2026-01-01", timezone: "Not/AZone" },
        { rrule: "FREQ=DAILY", dtstart: "2026-02-30T09:00:00" },
        { rrule: "FREQ=DAILY;UNTIL=20260230", dtstart: "2026-01-01" },
    ]) {
        assert.equal(
            (
                await client.callTool({
                    name: "next_rrule_runs",
                    arguments: args,
                })
            ).isError,
            true,
            JSON.stringify(args),
        );
    }
});

test("next_rrule_runs expands YEARLY BYMONTHDAY across months and skips ahead to a far after", {
    timeout: 10000,
}, async (t) => {
    const client = await clientFor(t);
    // Without BYMONTH, a yearly BYMONTHDAY applies to every month (RFC 5545).
    const monthly15th = await call(client, "next_rrule_runs", {
        rrule: "FREQ=YEARLY;BYMONTHDAY=15",
        dtstart: "2026-01-01T00:00:00Z",
        count: 3,
    });
    assert.deepEqual(
        monthly15th.runs.map((r) => r.utc),
        [
            "2026-01-15T00:00:00Z",
            "2026-02-15T00:00:00Z",
            "2026-03-15T00:00:00Z",
        ],
    );
    // A far-future after on a daily rule stays cheap.
    const far = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY",
        dtstart: "2026-01-01T09:00:00Z",
        after: "2200-01-01T00:00:00Z",
        count: 2,
    });
    assert.deepEqual(
        far.runs.map((r) => r.utc),
        ["2200-01-01T09:00:00Z", "2200-01-02T09:00:00Z"],
    );
    // Skipped occurrences before after still count toward COUNT.
    const counted = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY;COUNT=10",
        dtstart: "2026-01-01T09:00:00Z",
        after: "2026-01-05T09:00:00Z",
    });
    assert.deepEqual(
        counted.runs.map((r) => r.utc),
        [
            "2026-01-06T09:00:00Z",
            "2026-01-07T09:00:00Z",
            "2026-01-08T09:00:00Z",
            "2026-01-09T09:00:00Z",
            "2026-01-10T09:00:00Z",
        ],
    );
});

test("next_rrule_runs keeps yearly ordinals, DST folds and gaps, and skipped days straight", async (t) => {
    const client = await clientFor(t);
    const utc = async (args) =>
        (await call(client, "next_rrule_runs", args)).runs.map((r) => r.utc);
    // Without BYMONTH, 1MO is the year's first Monday and BYMONTHDAY only filters it.
    assert.deepEqual(
        await utc({
            rrule: "FREQ=YEARLY;BYMONTHDAY=1,2,3,4,5,6,7;BYDAY=1MO",
            dtstart: "2026-01-05T09:00:00Z",
            count: 3,
        }),
        [
            "2026-01-05T09:00:00Z",
            "2027-01-04T09:00:00Z",
            "2028-01-03T09:00:00Z",
        ],
    );
    // A dtstart in the second 01:30 of a DST fold is itself the first run.
    assert.deepEqual(
        await utc({
            rrule: "FREQ=DAILY;COUNT=2",
            dtstart: "2026-11-01T01:30:00-05:00",
            timezone: "America/New_York",
            count: 2,
        }),
        ["2026-11-01T06:30:00Z", "2026-11-02T06:30:00Z"],
    );
    // A dtstart in a DST gap moves forward once; the next day is back at 02:30.
    assert.deepEqual(
        await utc({
            rrule: "FREQ=DAILY",
            dtstart: "2026-03-29T02:30:00",
            timezone: "Europe/Berlin",
            count: 2,
        }),
        ["2026-03-29T01:30:00Z", "2026-03-30T00:30:00Z"],
    );
    // Samoa skipped 2011-12-30: that day resolves to the 31st, which runs once.
    assert.deepEqual(
        await utc({
            rrule: "FREQ=DAILY",
            dtstart: "2011-12-29T09:00:00",
            timezone: "Pacific/Apia",
            count: 3,
        }),
        [
            "2011-12-29T19:00:00Z",
            "2011-12-30T19:00:00Z",
            "2011-12-31T19:00:00Z",
        ],
    );
    // The same skip deep in the COUNT budget must not consume a COUNT slot:
    // Apia's 3650-run series ends on local 2021-12-17, one day later than an
    // identical series without the skip, so both the 3649th and the 3650th
    // occurrence are still after 2021-12-15T00:00:00Z.
    assert.deepEqual(
        await utc({
            rrule: "FREQ=DAILY;COUNT=3650",
            dtstart: "2011-12-20T06:00:00",
            timezone: "Pacific/Apia",
            after: "2021-12-15T00:00:00Z",
            count: 50,
        }),
        ["2021-12-15T17:00:00Z", "2021-12-16T17:00:00Z"],
    );
    assert.deepEqual(
        await utc({
            rrule: "FREQ=DAILY;COUNT=3650",
            dtstart: "2011-12-20T06:00:00",
            timezone: "Pacific/Apia",
            after: "2021-12-16T00:00:00Z",
            count: 50,
        }),
        ["2021-12-16T17:00:00Z"],
    );
    // A skipped local date named by BYMONTHDAY yields no run and consumes no COUNT
    // slot, matching the skipped-day handling when after is present.
    const skippedMonthDay = await call(client, "next_rrule_runs", {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=30;COUNT=3",
        dtstart: "2011-11-30T09:00:00",
        timezone: "Pacific/Apia",
        count: 5,
    });
    assert.deepEqual(
        skippedMonthDay.runs.map((run) => run.local),
        [
            "2011-11-30T09:00:00-10:00[Pacific/Apia]",
            "2012-01-30T09:00:00+14:00[Pacific/Apia]",
            "2012-03-30T09:00:00+14:00[Pacific/Apia]",
        ],
    );
    // Dhaka moved 23:00 to midnight on 2009-06-19: the 23:30 run shifts to the next
    // date but is not lost.
    const midnightGap = await call(client, "next_rrule_runs", {
        rrule: "FREQ=DAILY;COUNT=3",
        dtstart: "2009-06-18T23:30:00",
        timezone: "Asia/Dhaka",
        count: 5,
    });
    assert.deepEqual(
        midnightGap.runs.map((run) => run.local),
        [
            "2009-06-18T23:30:00+06:00[Asia/Dhaka]",
            "2009-06-20T00:30:00+07:00[Asia/Dhaka]",
            "2009-06-20T23:30:00+07:00[Asia/Dhaka]",
        ],
    );
});

test("geohash_encode matches the reference vector and sizes cells", async (t) => {
    const client = await clientFor(t);
    // Cell edges belong to the upper cell: (0,0) encodes as s0000000, not 7zzzzzz.
    assert.deepEqual(
        await call(client, "geohash_encode", {
            latitude: 0,
            longitude: 0,
            precision: 7,
        }),
        { geohash: "s000000", precision: 7 },
    );
    // Wikipedia's example point (Denmark) at precision 11.
    assert.deepEqual(
        await call(client, "geohash_encode", {
            latitude: 57.64911,
            longitude: 10.40744,
            precision: 11,
        }),
        { geohash: "u4pruydqqvj", precision: 11 },
    );
    assert.deepEqual(
        await call(client, "geohash_encode", {
            latitude: 57.64911,
            longitude: 10.40744,
            precision: 1,
        }),
        { geohash: "u", precision: 1 },
    );
});

test("geohash_decode returns center and bounds, and round-trips", async (t) => {
    const client = await clientFor(t);
    const decoded = await call(client, "geohash_decode", {
        geohash: "U4PRUYDQQVJ",
    });
    assert.equal(decoded.geohash, "u4pruydqqvj");
    assert.equal(decoded.precision, 11);
    assert.ok(
        Math.abs(decoded.latitude_center - 57.64911) < 0.00001,
        decoded.latitude_center,
    );
    assert.ok(
        Math.abs(decoded.longitude_center - 10.40744) < 0.00001,
        decoded.longitude_center,
    );
    assert.ok(decoded.bounds.south < decoded.latitude_center);
    assert.ok(decoded.latitude_center < decoded.bounds.north);
    assert.ok(decoded.bounds.west < decoded.longitude_center);
    assert.ok(decoded.longitude_center < decoded.bounds.east);
    const reencoded = await call(client, "geohash_encode", {
        latitude: decoded.latitude_center,
        longitude: decoded.longitude_center,
        precision: 11,
    });
    assert.equal(reencoded.geohash, "u4pruydqqvj");
});

test("geohash tools reject out-of-range and malformed input", async (t) => {
    const client = await clientFor(t);
    for (const args of [
        {
            name: "geohash_encode",
            arguments: { latitude: 90.5, longitude: 0, precision: 7 },
        },
        {
            name: "geohash_encode",
            arguments: { latitude: 0, longitude: -180.5, precision: 7 },
        },
        {
            name: "geohash_encode",
            arguments: { latitude: 0, longitude: 0, precision: 0 },
        },
        {
            name: "geohash_encode",
            arguments: { latitude: 0, longitude: 0, precision: 13 },
        },
        {
            name: "geohash_encode",
            arguments: { latitude: 0, longitude: 0, precision: 2.5 },
        },
        { name: "geohash_decode", arguments: { geohash: "uai" } },
        { name: "geohash_decode", arguments: { geohash: "u4pruydqqvja" } },
        { name: "geohash_decode", arguments: { geohash: "u4pr ydqqvj" } },
    ]) {
        assert.equal(
            (await client.callTool(args)).isError,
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

test("url_build constructs encoded URLs, repeated query keys and IPv6 hosts", async (t) => {
    const client = await clientFor(t);
    const built = await call(client, "url_build", {
        scheme: "https",
        host: "example.com",
        path: "/a b",
        query: { q: ["x y", "z"], tag: "v" },
        fragment: "top",
    });
    assert.equal(built.url, "https://example.com/a%20b?q=x+y&q=z&tag=v#top");
    assert.equal(built.host, "example.com");
    assert.equal(built.path, "/a%20b");
    assert.deepEqual(built.query.q, ["x y", "z"]);
    assert.equal(built.fragment, "top");

    const ipv6 = await call(client, "url_build", {
        scheme: "https",
        host: "::1",
        port: 8443,
        path: "/",
    });
    assert.equal(ipv6.url, "https://[::1]:8443/");
    assert.equal(ipv6.host, "::1");
    assert.equal(ipv6.port, 8443);

    const defaultPort = await call(client, "url_build", {
        scheme: "https",
        host: "example.com",
        port: 443,
    });
    assert.equal(defaultPort.url, "https://example.com/");
    assert.equal(defaultPort.port, 443);

    for (const args of [
        { scheme: "https", host: "example.com/path" },
        { scheme: "https", host: "user@example.com" },
        { scheme: "https", host: "[::1]:8443" },
        { scheme: "https", host: "[::1]:443" },
        { scheme: "https", host: "example.com", path: "//evil" },
        { scheme: "https", host: "example.com", path: "\\evil" },
        { scheme: "https", host: "example.com", path: "/a/..//evil" },
        { scheme: "https", host: "example.com", port: 0 },
    ]) {
        assert.equal(
            (await client.callTool({ name: "url_build", arguments: args }))
                .isError,
            true,
            JSON.stringify(args),
        );
    }

    const normalized = await call(client, "url_build", {
        scheme: "https",
        host: "example.com",
        path: "/a/../b",
    });
    assert.equal(normalized.path, "/b");
});

test("url_build bounds query counts and value lengths", async (t) => {
    const client = await clientFor(t);
    const atLimit = await call(client, "url_build", {
        scheme: "https",
        host: "example.com",
        query: {
            q: Array.from({ length: 100 }, (_, i) => `v${i}`),
        },
    });
    assert.equal(atLimit.query.q.length, 100);
    assert.equal(atLimit.query.q[99], "v99");

    const maxValue = "x".repeat(2048);
    const longValue = await call(client, "url_build", {
        scheme: "https",
        host: "example.com",
        query: { q: maxValue },
    });
    assert.equal(longValue.query.q[0], maxValue);

    const maxKeys = Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [`k${i}`, "v"]),
    );
    const atKeyLimit = await call(client, "url_build", {
        scheme: "https",
        host: "example.com",
        query: maxKeys,
    });
    assert.equal(Object.keys(atKeyLimit.query).length, 100);

    const tooManyKeys = Object.fromEntries(
        Array.from({ length: 101 }, (_, i) => [`k${i}`, "v"]),
    );
    for (const [reason, query] of [
        ["long string value", { q: "x".repeat(2049) }],
        ["long array value", { q: ["ok", "x".repeat(2049)] }],
        ["too many values per key", { q: Array(101).fill("v") }],
        ["too many keys", tooManyKeys],
        [
            "too many values across keys",
            { a: Array(60).fill("v"), b: Array(41).fill("v") },
        ],
    ]) {
        const result = await client.callTool({
            name: "url_build",
            arguments: { scheme: "https", host: "example.com", query },
        });
        assert.equal(result.isError, true, reason);
    }
});

test("url_parse keeps query keys that collide with object properties", async (t) => {
    const client = await clientFor(t);
    const result = await call(client, "url_parse", {
        url: "https://example.com/?toString=x&__proto__=y&constructor=z",
    });
    assert.deepEqual(result.query.toString, ["x"]);
    assert.deepEqual(
        Object.getOwnPropertyDescriptor(result.query, "__proto__")?.value,
        ["y"],
    );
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

test("levenshtein rejects quadratic cell products past the DP cell cap", async (t) => {
    const client = await clientFor(t);
    const result = await client.callTool({
        name: "levenshtein",
        arguments: { a: "a".repeat(5000), b: "b".repeat(5000) },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cell limit/i);

    // Asymmetric inputs within the 2,000,000 cell budget still succeed.
    const ok = await call(client, "levenshtein", {
        a: "a".repeat(10000),
        b: "b".repeat(100),
    });
    assert.equal(ok.distance, 10000);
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
        "&#0;",
        "&amp",
        "&constructor;",
    ])
        assert.equal((await decode(text, "html")).output, text, text);
});

test("transform_encoding decodes legacy HTML numeric references as punctuation", async (t) => {
    const client = await clientFor(t);
    const { output } = await call(client, "transform_encoding", {
        text: "&#128;15 &#x93;Hello&#x94;&#x97; &#129; &#x1f642;",
        format: "html",
        direction: "decode",
    });
    assert.equal(output, "€15 “Hello”— \u0081 🙂");
});

test("transform_encoding rejects incomplete explicit base64 padding", async (t) => {
    const client = await clientFor(t);
    for (const format of ["base64", "base64url"]) {
        const malformed = await client.callTool({
            name: "transform_encoding",
            arguments: { text: "TQ=", format, direction: "decode" },
        });
        assert.equal(malformed.isError, true);
        for (const text of ["TQ", "TQ==", "TQ= ="]) {
            const result = await call(client, "transform_encoding", {
                text,
                format,
                direction: "decode",
            });
            assert.equal(result.output, "M");
        }
    }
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

test("text stats counts Unicode line separators and NEL whitespace", async (t) => {
    const client = await clientFor(t);
    assert.deepEqual(
        await call(client, "text_stats", {
            text: "a\u0085b\u2028c\u2029d\r\ne",
        }),
        {
            characters: 10,
            charactersNoWhitespace: 5,
            words: 5,
            lines: 5,
            sentences: 1,
        },
    );
    assert.deepEqual(await call(client, "text_stats", { text: "\u0085" }), {
        characters: 1,
        charactersNoWhitespace: 0,
        words: 0,
        lines: 2,
        sentences: 0,
    });
});

const b64urlJson = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
const jwtNote =
    "Decoded values only: no signature is checked, so the header and claims are unauthenticated. exp and nbf are compared against the local clock or at.";

test("jwt_inspect checks exp and nbf of decoded header and claims at an instant", async (t) => {
    const client = await clientFor(t);
    const header = { alg: "HS256", typ: "JWT" };
    const claims = { sub: "user-123", exp: 1000, nbf: 500, iat: 250 };

    assert.deepEqual(
        await call(client, "jwt_inspect", {
            header,
            claims,
            at: "1970-01-01T00:10:00Z",
        }),
        {
            algorithm: "HS256",
            timing: {
                asOf: "1970-01-01T00:10:00Z",
                expiresAt: "1970-01-01T00:16:40.000Z",
                expired: false,
                notBefore: "1970-01-01T00:08:20.000Z",
                notYetValid: false,
                issuedAt: "1970-01-01T00:04:10.000Z",
            },
            verified: false,
            note: jwtNote,
        },
    );

    const early = await call(client, "jwt_inspect", {
        header,
        claims,
        at: "1970-01-01T00:05:00Z",
    });
    assert.equal(early.timing.notYetValid, true);
    assert.equal(early.timing.expired, false);

    // RFC 7519 requires the current time to be strictly before exp.
    const atExpiry = await call(client, "jwt_inspect", {
        header,
        claims,
        at: "1970-01-01T00:16:40Z",
    });
    assert.equal(atExpiry.timing.notYetValid, false);
    assert.equal(atExpiry.timing.expired, true);
});

test("jwt_inspect handles unsecured headers and ignores non-numeric timing claims", async (t) => {
    const client = await clientFor(t);
    const header = { alg: "none", typ: "JWT" };
    const unsecured = await call(client, "jwt_inspect", {
        header,
        claims: { sub: "u" },
        at: "2026-01-01T00:00:00Z",
    });
    assert.equal(unsecured.algorithm, "none");
    assert.deepEqual(unsecured.timing, { asOf: "2026-01-01T00:00:00Z" });
    assert.equal(unsecured.verified, false);

    const oddClaims = await call(client, "jwt_inspect", {
        header,
        claims: { exp: "4102444800", nbf: null, iat: 1e300 },
        at: "2026-01-01T00:00:00Z",
    });
    assert.deepEqual(oddClaims.timing, {
        asOf: "2026-01-01T00:00:00Z",
        issuedAt: null,
    });

    const defaultClock = await call(client, "jwt_inspect", {
        header,
        claims: { sub: "u" },
    });
    assert.match(defaultClock.timing.asOf, /^\d{4}-\d{2}-\d{2}T/);
});

test("jwt_inspect rejects raw tokens and malformed decoded input", async (t) => {
    const client = await clientFor(t);
    const header = { alg: "none" };
    const claims = { sub: "x" };
    const rawToken = `${b64urlJson(header)}.${b64urlJson(claims)}.`;
    for (const args of [
        { token: rawToken },
        { header: rawToken, claims },
        { header: b64urlJson(header), claims },
        { header, claims: rawToken },
        { header, claims: b64urlJson(claims) },
        { header },
        { header, claims: [] },
        { header: {}, claims },
        { header: { alg: 123 }, claims },
        { header, claims, at: "yesterday" },
    ]) {
        const result = await client.callTool({
            name: "jwt_inspect",
            arguments: args,
        });
        assert.equal(result.isError, true, JSON.stringify(args));
    }
});
