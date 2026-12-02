import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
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
                "date_weekday",
                "add_business_days",
                "distance_between",
                "convert_color",
                "inverse_planar_arm",
                "next_rrule_runs",
                "geohash_encode",
                "geohash_decode",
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

test("color conversion round-trips hex, RGB and HSL", async (t) => {
    const client = await clientFor(t);
    const red = await call(client, "convert_color", { color: "#f00" });
    assert.equal(red.hex, "#ff0000");
    assert.deepEqual(red.rgb, { r: 255, g: 0, b: 0 });
    assert.deepEqual(red.hsl, { h: 0, s: 100, l: 50 });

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
        "#12",
        "#fffff",
        "rgb(256, 0, 0)",
        "rgb(0, 0)",
        "hsl(0, 101%, 50%)",
        "hsl(0, 50%, 101%)",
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
