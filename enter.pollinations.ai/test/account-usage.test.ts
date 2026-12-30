import { SELF } from "cloudflare:test";
import { getLogger } from "@logtape/logtape";
import { expect, vi } from "vitest";
import { fetchTinybirdRows } from "../src/services/tinybird.ts";
import { createApiKeyViaApi, test } from "./fixtures.ts";

const authHeaders = (accountToken: string) => ({
    Authorization: `Bearer ${accountToken}`,
});

test("mixed historical and canonical usage stays separate in daily JSON and CSV", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const ids = [
        "claude-large",
        "anthropic/claude-opus-5",
        "owner/custom-model",
    ];
    mocks.tinybird.state.dailyResponse = ids.map((model, index) => ({
        date: "2026-09-07",
        api_key_id: "key_history",
        api_key: "history-fixture",
        model,
        meter_source: "pack",
        requests: [10, 5, 1][index],
        cost_usd: [2, 1, 0.5][index],
    }));
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?days=30",
        {
            headers: authHeaders(accountToken),
        },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
        usage: Array<{ model: string; requests: number; cost_usd: number }>;
    };
    expect(body.usage.map((row) => row.model)).toEqual(ids);
    expect(body.usage.reduce((sum, row) => sum + row.requests, 0)).toBe(16);
    expect(body.usage.reduce((sum, row) => sum + row.cost_usd, 0)).toBe(3.5);
    const csvResponse = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?days=30&format=csv",
        {
            headers: authHeaders(accountToken),
        },
    );
    expect(csvResponse.status).toBe(200);
    const csv = await csvResponse.text();
    for (const id of ids) expect(csv).toContain(`,${id},`);
    expect(csv.trim().split("\n")).toHaveLength(4);
});

test("activity filters, cursors and exports keep the exact recorded model ID", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const ids = [
        "claude-large",
        "anthropic/claude-opus-5",
        "owner/custom-model",
        "retired-unknown",
    ];
    mocks.tinybird.state.usageResponse = ids.map((model, index) => ({
        cursor_event_id: `event-${index}`,
        timestamp: "2026-09-07 10:00:00",
        type: "generate.text",
        model,
        api_key_id: "key_history",
        api_key: "history-fixture",
        api_key_type: "secret",
        meter_source: "pack",
        input_text_tokens: 10,
        input_cached_tokens: 0,
        input_audio_tokens: 0,
        input_audio_seconds: 0,
        input_image_tokens: 0,
        output_text_tokens: 20,
        output_reasoning_tokens: 0,
        output_audio_tokens: 0,
        output_audio_seconds: 0,
        output_image_tokens: 0,
        output_video_seconds: 0,
        cost_usd: 1,
        response_time_ms: 123,
    }));
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30",
        {
            headers: authHeaders(accountToken),
        },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
        usage: Array<{
            model: string;
            cursor_event_id: string;
            input_video_tokens: number;
        }>;
    };
    expect(body.usage.map((row) => row.model)).toEqual(ids);
    expect(body.usage[0].cursor_event_id).toBe("event-0");
    expect(body.usage[0].input_video_tokens).toBe(0);

    // The real route must pass each exact selection through to Tinybird;
    // mapping an old ID to the current model would change historical meaning.
    for (const id of ids) {
        const query = new URLSearchParams({
            days: "30",
            models: id,
            before: "2026-09-07 10:00:00",
            before_event_id: "event-0",
        });
        const filtered = await SELF.fetch(
            `http://localhost:3000/api/account/usage?${query}`,
            { headers: authHeaders(accountToken) },
        );
        expect(filtered.status).toBe(200);
        const call = mocks.tinybird.state.pipeCalls.at(-1);
        expect(call?.query.models).toBe(id);
        expect(call?.query.before_event_id).toBe("event-0");
    }
    const csvResponse = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30&format=csv",
        { headers: authHeaders(accountToken) },
    );
    expect(csvResponse.status).toBe(200);
    const csv = await csvResponse.text();
    for (const id of ids) expect(csv).toContain(`,${id},`);
    expect(csv.trim().split("\n")).toHaveLength(5);
});

async function createUsageApiKey(accountToken: string) {
    const created = await createApiKeyViaApi(accountToken, {
        name: "usage-read-key",
        accountPermissions: ["usage"],
    });
    return created.key;
}

test("GET /api/account/usage/daily forwards api_key_ids filter to the pipe", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    mocks.tinybird.state.dailyResponse = [
        {
            date: "2026-04-14",
            api_key_id: "key_abc123",
            api_key: "debug-usage-fixture",
            model: "openai/gpt-5-nano",
            meter_source: "tier",
            requests: 3,
            cost_usd: 10,
        },
    ];

    const unfiltered = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?days=30",
        { headers: authHeaders(accountToken) },
    );
    expect(unfiltered.status).toBe(200);
    const unfilteredBody = (await unfiltered.json()) as {
        usage: Array<Record<string, unknown>>;
    };
    expect(unfilteredBody.usage).toHaveLength(1);
    expect(unfilteredBody.usage[0].api_key_id).toBe("key_abc123");
    expect(unfilteredBody.usage[0].api_key).toBe("debug-usage-fixture");

    const filteredSingle = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?days=30&api_key_ids=key_abc123",
        { headers: authHeaders(accountToken) },
    );
    expect(filteredSingle.status).toBe(200);

    const filteredMulti = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?days=30&api_key_ids=key_def456,key_abc123",
        { headers: authHeaders(accountToken) },
    );
    expect(filteredMulti.status).toBe(200);

    const dailyCalls = mocks.tinybird.state.pipeCalls.filter((call) =>
        call.url.includes("activity_usage_chart.json"),
    );
    expect(dailyCalls).toHaveLength(3);
    expect(dailyCalls[0].query.api_key_ids).toBeUndefined();
    expect(dailyCalls[0].query.grain).toBe("day");
    expect(dailyCalls[1].query.api_key_ids).toBe("key_abc123");
    // Multi-key filter is sorted and deduped before forwarding
    expect(dailyCalls[2].query.api_key_ids).toBe("key_abc123,key_def456");
    expect(dailyCalls[0].query.since).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(dailyCalls[0].query.until).toMatch(/^\d{4}-\d{2}-\d{2}/);
});

test("GET /api/account/usage/daily?format=csv includes API key columns", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    mocks.tinybird.state.dailyResponse = [
        {
            date: "2026-04-14",
            api_key_id: "key_abc123",
            api_key: "debug-usage-fixture",
            model: "openai/gpt-5-nano",
            meter_source: "tier",
            requests: 3,
            cost_usd: 10,
        },
    ];

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?days=30&format=csv",
        { headers: authHeaders(accountToken) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/csv");

    const csv = await response.text();
    const [header, ...rows] = csv.split("\n");

    expect(header).toBe(
        "date,api_key_id,api_key,model,meter_source,requests,cost_usd",
    );
    expect(rows[0]).toBe(
        "2026-04-14,key_abc123,debug-usage-fixture,openai/gpt-5-nano,tier,3,10",
    );
});

test("GET /api/account/usage/daily maps selected periods to exact windows", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const day = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?granularity=day&period=2026-04-24",
        { headers: authHeaders(accountToken) },
    );
    expect(day.status).toBe(200);

    const week = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?granularity=week&period=2026-W17",
        { headers: authHeaders(accountToken) },
    );
    expect(week.status).toBe(200);

    const month = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?granularity=month&period=2026-04",
        { headers: authHeaders(accountToken) },
    );
    expect(month.status).toBe(200);

    const dailyCalls = mocks.tinybird.state.pipeCalls.filter((call) =>
        call.url.includes("activity_usage_chart.json"),
    );
    expect(dailyCalls).toHaveLength(3);
    expect(dailyCalls[0].query.since).toBe("2026-04-24 00:00:00");
    expect(dailyCalls[0].query.until).toBe("2026-04-25 00:00:00");
    expect(dailyCalls[0].query.grain).toBe("hour");
    expect(dailyCalls[0].query.timezone).toBe("UTC");
    expect(dailyCalls[1].query.since).toBe("2026-04-20 00:00:00");
    expect(dailyCalls[1].query.until).toBe("2026-04-27 00:00:00");
    expect(dailyCalls[1].query.grain).toBe("day");
    expect(dailyCalls[2].query.since).toBe("2026-04-01 00:00:00");
    expect(dailyCalls[2].query.until).toBe("2026-05-01 00:00:00");
    expect(dailyCalls[2].query.grain).toBe("day");
});

for (const [timezone, period] of [
    ["Europe/Berlin", "2026-03-29"],
    ["Asia/Kolkata", "2026-04-24"],
    ["Australia/Lord_Howe", "2026-10-04"],
]) {
    test(`usage periods retain wall-calendar bounds for ${timezone}`, async ({
        accountToken,
        mocks,
    }) => {
        await mocks.enable("tinybird");
        const next = new Date(`${period}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        const query = new URLSearchParams({
            granularity: "day",
            period,
            timezone,
        });
        for (const path of ["usage/daily", "usage"]) {
            const response = await SELF.fetch(
                `http://localhost:3000/api/account/${path}?${query}`,
                { headers: authHeaders(accountToken) },
            );
            expect(response.status).toBe(200);
            expect(mocks.tinybird.state.pipeCalls.at(-1)?.query).toMatchObject({
                timezone: new Intl.DateTimeFormat("en-US", {
                    timeZone: timezone,
                }).resolvedOptions().timeZone,
                since: `${period} 00:00:00`,
                until: `${next.toISOString().slice(0, 10)} 00:00:00`,
            });
        }
    });
}

test("usage rejects invalid timezones before calling Tinybird", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    for (const timezone of ["Invalid/Zone", "+02:00", ""]) {
        const query = new URLSearchParams({ timezone });
        for (const path of ["usage", "usage/daily"]) {
            const response = await SELF.fetch(
                `http://localhost:3000/api/account/${path}?${query}`,
                { headers: authHeaders(accountToken) },
            );
            expect(response.status).toBe(400);
        }
    }
    expect(mocks.tinybird.state.pipeCalls).toHaveLength(0);
});

test("usage canonicalizes timezone names before forwarding them", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?timezone=europe/berlin",
        { headers: authHeaders(accountToken) },
    );
    expect(response.status).toBe(200);
    expect(mocks.tinybird.state.pipeCalls.at(-1)?.query.timezone).toBe(
        "Europe/Berlin",
    );
});

test("usage rolling windows and future-period validation use local today", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    for (const timezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
        const parts = Object.fromEntries(
            new Intl.DateTimeFormat("en-US", {
                timeZone: timezone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
            })
                .formatToParts(new Date())
                .map(({ type, value }) => [type, value]),
        );
        const today = `${parts.year}-${parts.month}-${parts.day}`;
        const next = new Date(`${today}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        const tomorrow = next.toISOString().slice(0, 10);
        const query = new URLSearchParams({ timezone, days: "1" });
        const rolling = await SELF.fetch(
            `http://localhost:3000/api/account/usage/daily?${query}`,
            { headers: authHeaders(accountToken) },
        );
        expect(rolling.status).toBe(200);
        expect(mocks.tinybird.state.pipeCalls.at(-1)?.query).toMatchObject({
            since: `${today} 00:00:00`,
            until: `${tomorrow} 00:00:00`,
            timezone,
        });
        query.set("granularity", "day");
        query.set("period", today);
        expect(
            (
                await SELF.fetch(
                    `http://localhost:3000/api/account/usage/daily?${query}`,
                    { headers: authHeaders(accountToken) },
                )
            ).status,
        ).toBe(200);
        query.set("period", tomorrow);
        expect(
            (
                await SELF.fetch(
                    `http://localhost:3000/api/account/usage/daily?${query}`,
                    { headers: authHeaders(accountToken) },
                )
            ).status,
        ).toBe(400);
    }
});

test("GET /api/account/usage/daily derives pipe grain from selected period", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const day = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?granularity=day&period=2026-04-24",
        { headers: authHeaders(accountToken) },
    );
    expect(day.status).toBe(200);

    const monthWithIgnoredGrain = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?granularity=month&period=2026-04&grain=hour",
        { headers: authHeaders(accountToken) },
    );
    expect(monthWithIgnoredGrain.status).toBe(200);

    const dailyCalls = mocks.tinybird.state.pipeCalls.filter((call) =>
        call.url.includes("activity_usage_chart.json"),
    );
    expect(dailyCalls).toHaveLength(2);
    expect(dailyCalls[0].query.grain).toBe("hour");
    expect(dailyCalls[1].query.grain).toBe("day");
});

test("GET /api/account/usage/daily rejects periods outside supported bounds", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const beforeUsage = await SELF.fetch(
        "http://localhost:3000/api/account/usage/daily?granularity=day&period=2025-12-31",
        { headers: authHeaders(accountToken) },
    );
    expect(beforeUsage.status).toBe(400);

    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const futurePeriod = tomorrow.toISOString().slice(0, 10);
    const future = await SELF.fetch(
        `http://localhost:3000/api/account/usage/daily?granularity=day&period=${futurePeriod}`,
        { headers: authHeaders(accountToken) },
    );
    expect(future.status).toBe(400);
});

test("GET /api/account/usage forwards stable cursor and returns event cursor", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    mocks.tinybird.state.usageResponse = [
        {
            cursor_event_id: "event-2",
            warning: "reasoning_exhausted",
            output_token_limit: 3000,
            timestamp: "2026-04-14 12:10:00",
            type: "generate.text",
            model: "deepseek/deepseek-v4.1-flash-1017",
            api_key_id: "key_abc123",
            api_key: "alpha",
            api_key_type: "secret",
            meter_source: "tier",
            input_text_tokens: 10,
            input_cached_tokens: 0,
            input_audio_tokens: 0,
            input_audio_seconds: 0,
            input_image_tokens: 0,
            output_text_tokens: 0,
            output_reasoning_tokens: 3000,
            output_audio_tokens: 0,
            output_audio_seconds: 0,
            output_image_tokens: 0,
            output_video_seconds: 0,
            cost_usd: 1,
            response_time_ms: 123,
        },
    ];

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30&limit=25&before=2026-04-14%2012%3A10%3A00&before_event_id=event-1",
        { headers: authHeaders(accountToken) },
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
        usage: Array<Record<string, unknown>>;
    };
    expect(body.usage[0]).toMatchObject({
        warning: "reasoning_exhausted",
        output_token_limit: 3000,
    });
    expect(body.usage[0].cursor_event_id).toBe("event-2");
    expect(body.usage[0].api_key_id).toBe("key_abc123");

    const usageCalls = mocks.tinybird.state.pipeCalls.filter((call) =>
        call.url.includes("activity_usage_transactions.json"),
    );
    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0].query.before).toBe("2026-04-14 12:10:00");
    expect(usageCalls[0].query.before_event_id).toBe("event-1");

    // Clients send the cursor back as ISO 8601, which Tinybird's DateTime()
    // rejects, so it must reach the pipe as "YYYY-MM-DD HH:MM:SS".
    const isoCursor = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30&limit=25&before=2026-04-14T12%3A10%3A00.000Z&before_event_id=event-1",
        { headers: authHeaders(accountToken) },
    );
    expect(isoCursor.status).toBe(200);
    expect(mocks.tinybird.state.pipeCalls.at(-1)?.query.before).toBe(
        "2026-04-14 12:10:00",
    );

    const invalidCursor = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30&before=not-a-date",
        { headers: authHeaders(accountToken) },
    );
    expect(invalidCursor.status).toBe(400);
});

test("GET /api/account/usage accepts account usage permission", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    mocks.tinybird.state.usageResponse = [
        {
            cursor_event_id: "event-admin",
            timestamp: "2026-04-14 12:10:00",
            type: "generate.text",
            model: "openai/gpt-5-nano",
            api_key_id: "key_abc123",
            api_key: "alpha",
            api_key_type: "secret",
            meter_source: "tier",
            input_text_tokens: 10,
            input_cached_tokens: 0,
            input_audio_tokens: 0,
            input_audio_seconds: 0,
            input_image_tokens: 0,
            output_text_tokens: 20,
            output_reasoning_tokens: 0,
            output_audio_tokens: 0,
            output_audio_seconds: 0,
            output_image_tokens: 0,
            output_video_seconds: 0,
            cost_usd: 1,
            response_time_ms: 123,
        },
    ];

    const usageKey = await createUsageApiKey(accountToken);
    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30&limit=1",
        {
            headers: {
                authorization: `Bearer ${usageKey}`,
            },
        },
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
        usage: Array<Record<string, unknown>>;
    };
    expect(body.usage[0].cursor_event_id).toBe("event-admin");
});

test("GET /api/account/usage forwards table filters to the pipe", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30&limit=15&api_key_ids=key_b,key_a,key_a&models=gpt-b,gpt-a,gpt-a",
        { headers: authHeaders(accountToken) },
    );

    expect(response.status).toBe(200);

    const usageCalls = mocks.tinybird.state.pipeCalls.filter((call) =>
        call.url.includes("activity_usage_transactions.json"),
    );
    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0].query.limit).toBe("15");
    expect(usageCalls[0].query.api_key_ids).toBe("key_a,key_b");
    expect(usageCalls[0].query.models).toBe("gpt-a,gpt-b");
});

// Tinybird reads `limit` as Int32, so a fractional value must fail here, not
// upstream as a 500.
test("GET /api/account/usage rejects a non-integer limit", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?limit=1.5",
        { headers: authHeaders(accountToken) },
    );

    expect(response.status).toBe(400);
    expect(
        mocks.tinybird.state.pipeCalls.filter((call) =>
            call.url.includes("activity_usage_transactions.json"),
        ),
    ).toHaveLength(0);
});

test("GET /api/account/usage?format=csv renders rows and sets filename from limit", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    mocks.tinybird.state.usageResponse = [
        {
            cursor_event_id: "event-1",
            timestamp: "2026-04-14 12:10:00",
            type: "generate.text",
            model: "openai/gpt-5-nano",
            api_key_id: "key_abc123",
            api_key: "alpha",
            api_key_type: "secret",
            meter_source: "tier",
            input_text_tokens: 10,
            input_cached_tokens: 0,
            input_cache_write_tokens: 10089,
            input_audio_tokens: 0,
            input_audio_seconds: 0,
            input_image_tokens: 0.9216,
            input_video_tokens: 317,
            output_text_tokens: 20,
            output_reasoning_tokens: 0,
            output_audio_tokens: 0,
            output_audio_seconds: 0,
            output_image_tokens: 2.0736,
            output_video_seconds: 0,
            cost_usd: 1,
            response_time_ms: 123,
        },
    ];

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?format=csv&days=30&limit=50000",
        { headers: authHeaders(accountToken) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toContain(
        "latest-1-rows-30d",
    );

    const csv = await response.text();
    const lines = csv.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("timestamp,type,model");
    expect(lines[0]).not.toContain("cursor_event_id");
    expect(lines[1]).toContain("2026-04-14 12:10:00");
    expect(lines[1]).toContain("alpha");
    const columns = lines[0].split(",");
    const values = lines[1].split(",");
    expect(columns.slice(-2)).toEqual([
        "response_time_ms",
        "input_video_tokens",
    ]);
    expect(values.at(-1)).toBe("317");
    expect(values[columns.indexOf("input_image_tokens")]).toBe("0.9216");
    expect(values[columns.indexOf("output_image_tokens")]).toBe("2.0736");
    expect(columns.indexOf("input_cache_write_tokens")).toBe(
        columns.indexOf("input_cached_tokens") + 1,
    );
    expect(values[columns.indexOf("input_cache_write_tokens")]).toBe("10089");

    const jsonResponse = await SELF.fetch(
        "http://localhost:3000/api/account/usage?days=30",
        { headers: authHeaders(accountToken) },
    );
    expect(jsonResponse.status).toBe(200);
    const body = (await jsonResponse.json()) as {
        usage: Array<Record<string, unknown>>;
    };
    expect(body.usage[0].input_video_tokens).toBe(317);
    expect(body.usage[0].input_image_tokens).toBe(0.9216);
    expect(body.usage[0].output_image_tokens).toBe(2.0736);
    expect(body.usage[0].input_cache_write_tokens).toBe(10089);

    const usageCalls = mocks.tinybird.state.pipeCalls.filter((call) =>
        call.url.includes("activity_usage_transactions.json"),
    );
    expect(usageCalls).toHaveLength(2);
    expect(usageCalls[0].query.limit).toBe("50000");
});

test("GET /api/account/usage?format=csv neutralizes spreadsheet formulas", async ({
    accountToken,
    mocks,
}) => {
    await mocks.enable("tinybird");

    mocks.tinybird.state.usageResponse = [
        {
            cursor_event_id: "event-1",
            timestamp: "2026-04-14 12:10:00",
            type: "generate.text",
            model: "=1+1",
            api_key_id: "key_abc123",
            api_key: "+SUM(1,1)",
            api_key_type: "secret",
            meter_source: "tier",
            input_text_tokens: 10,
            input_cached_tokens: 0,
            input_audio_tokens: 0,
            input_audio_seconds: 0,
            input_image_tokens: 0,
            output_text_tokens: 20,
            output_reasoning_tokens: 0,
            output_audio_tokens: 0,
            output_audio_seconds: 0,
            output_image_tokens: 0,
            output_video_seconds: 0,
            cost_usd: 1,
            response_time_ms: 123,
        },
    ];

    const response = await SELF.fetch(
        "http://localhost:3000/api/account/usage?format=csv&days=30",
        { headers: authHeaders(accountToken) },
    );

    expect(response.status).toBe(200);
    const csv = await response.text();
    const lines = csv.trim().split("\n");
    expect(lines[1]).toContain(",'=1+1,");
    expect(lines[1]).toContain(`"'+SUM(1,1)"`);
});

test("Tinybird failures keep query values, headers and response bodies out of diagnostics", async ({
    mocks,
}) => {
    mocks.tinybird.handlerMap["localhost:7181"] = async () =>
        new Response("private-body", {
            status: 500,
            headers: { "x-request-id": "private-header" },
        });
    await mocks.enable("tinybird");
    const log = getLogger(["enter", "tinybird"]);
    const debug = vi.spyOn(log, "debug");
    const errors = vi.spyOn(log, "error");
    await expect(
        fetchTinybirdRows(
            "http://localhost:7181",
            "/v0/pipes/usage.json",
            "private-token",
            {
                user_id: "private-query",
            },
        ),
    ).rejects.toThrow(/^Tinybird error: 500$/);
    expect(debug).toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 500, pipe: "/v0/pipes/usage.json" }),
    );
    expect(JSON.stringify([debug.mock.calls, errors.mock.calls])).not.toContain(
        "private-",
    );
});

test("analytics timeouts stay 504 across activity routes instead of becoming generic 500s", async ({
    accountToken,
    mocks,
}) => {
    for (const [host, handler] of Object.entries(mocks.tinybird.handlerMap)) {
        mocks.tinybird.handlerMap[host] = async (request) =>
            new URL(request.url).pathname.startsWith("/v0/pipes/")
                ? Response.json(
                      { error: "Timeout exceeded: maximum 20000 ms" },
                      { status: 408 },
                  )
                : handler(request);
    }
    await mocks.enable("tinybird");
    for (const path of [
        "usage/daily",
        "usage",
        "earnings",
        "earnings/transactions",
    ]) {
        const response = await SELF.fetch(
            `http://localhost:3000/api/account/${path}`,
            {
                headers: authHeaders(accountToken),
            },
        );
        expect(response.status).toBe(504);
        expect(await response.json()).toMatchObject({
            error: {
                code: "GATEWAY_TIMEOUT",
                message: "Analytics query timed out. Please try again.",
            },
        });
    }
});
