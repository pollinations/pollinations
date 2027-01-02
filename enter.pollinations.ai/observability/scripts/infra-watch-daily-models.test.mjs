import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const DAY = 1_797_552_000; // 2026-12-18 00:00 UTC

// Runs the endpoint's SQL on SQLite with the few ClickHouse functions it uses.
function run(rows) {
    const db = new DatabaseSync(":memory:");
    db.function("toDateTime", (value, _zone) => value);
    const aggregate = (name, step, result = (acc) => acc) =>
        db.aggregate(name, { start: () => null, step, result });
    aggregate("countIf", (acc, cond) => (acc ?? 0) + (cond ? 1 : 0));
    aggregate(
        "uniqIf",
        (acc, value, cond) =>
            cond ? new Set(acc ?? []).add(value) : new Set(acc ?? []),
        (acc) => acc?.size ?? 0,
    );
    db.exec(`CREATE TABLE generation_event_v2(
        request_id TEXT, start_time INTEGER, is_final INTEGER,
        resolved_model_requested TEXT, response_status INTEGER,
        model_provider_used TEXT, user_id TEXT, fallback_used INTEGER,
        error_message TEXT, private_model INTEGER, event_type TEXT,error_response_code TEXT)`);
    const insert = db.prepare(
        "INSERT INTO generation_event_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const row of rows)
        insert.run(
            row.request,
            DAY + (row.at ?? 60),
            row.final ? 1 : 0,
            row.model ?? "m/a",
            row.status,
            row.provider ?? "google",
            row.user ?? "u1",
            row.fallback ? 1 : 0,
            row.error ?? "undefined",
            row.private ? 1 : 0,
            row.type ?? "generate.text",
            row.code ?? "undefined",
        );
    const sql = readFileSync(
        new URL("../endpoints/infra_watch_daily_models.pipe", import.meta.url),
        "utf8",
    )
        .split("SQL >")[1]
        .split("TYPE endpoint")[0]
        .replace(/^\s*%\s*$/m, "")
        .replaceAll("{{UInt32(day_start, required=True)}}", String(DAY))
        .replace(/INTERVAL (\d+) DAY/g, (_, n) => String(n * 86_400))
        .replace(/INTERVAL (\d+) HOUR/g, (_, n) => String(n * 3_600));
    // SQLite has no ClickHouse `WITH expression AS alias`: inline each alias.
    const [, aliases, body] = sql.match(/WITH([\s\S]*?)SELECT([\s\S]*)/);
    const query = aliases
        .split(/,\n/)
        .map((line) => line.trim().match(/^([\s\S]+) AS (\w+)$/))
        .reduce(
            (text, [, expression, alias]) =>
                text.replace(
                    new RegExp(`\\b${alias}\\b`, "g"),
                    `(${expression})`,
                ),
            `SELECT${body}`,
        );
    const result = Object.fromEntries(
        db
            .prepare(query)
            .all()
            .map((row) => [row.model, { ...row }]),
    );
    db.close();
    return result;
}

// Every column, zero unless a case says otherwise.
const outcome = (counts) => ({
    final_requests: 0,
    final_2xx: 0,
    after_4xx: 0,
    before_4xx: 0,
    final_499: 0,
    final_5xx: 0,
    accounts_after_4xx: 0,
    accounts_before_4xx: 0,
    accounts_499: 0,
    accounts_5xx: 0,
    fallback_rescues: 0,
    ...counts,
});

const served = { final: true, status: 200, fallback: true };

test("a rescue needs a fallback answer after a real failed attempt", () => {
    const result = run([
        // Primary skipped before any call (payment or rate limit).
        { model: "skipped", request: "1", ...served },
        // A full GPU queue handed to the next backend is capacity.
        { model: "spill", request: "2", status: 503, error: "queue_full" },
        { model: "spill", request: "2", ...served },
        // An empty pool is an outage, even though it is a 503.
        { model: "outage", request: "3", status: 503, error: "overloaded" },
        { model: "outage", request: "3", ...served },
        // Two failed attempts before the rescue count as one rescue.
        { model: "twice", request: "4", status: 502, error: "upstream_error" },
        { model: "twice", request: "4", status: 503, error: "overloaded" },
        { model: "twice", request: "4", ...served },
        // A spill, then a failed fallback, then the next fallback answers.
        { model: "chain", request: "5", status: 503, error: "queue_full" },
        {
            model: "chain",
            request: "5",
            status: 502,
            error: "upstream_error",
            fallback: true,
        },
        { model: "chain", request: "5", ...served },
        // A rate-limited primary answered by a fallback is a rescue.
        { model: "limited", request: "7", status: 429, error: "rate_limited" },
        { model: "limited", request: "7", ...served },
        // A fallback that failed too is no rescue.
        { model: "failed", request: "8", status: 502, error: "upstream_error" },
        { model: "failed", request: "8", ...served, status: 502 },
        // A failed attempt answered without a fallback is no rescue.
        {
            model: "retried",
            request: "6",
            status: 502,
            error: "upstream_error",
        },
        { model: "retried", request: "6", final: true, status: 200 },
    ]);
    const rescues = Object.fromEntries(
        Object.entries(result).map(([model, row]) => [
            model,
            row.fallback_rescues,
        ]),
    );
    assert.deepEqual(rescues, {
        skipped: 0,
        spill: 0,
        outage: 1,
        twice: 1,
        chain: 1,
        retried: 0,
        limited: 1,
        failed: 0,
    });
});

test("a request is dated by its final row, with attempts across midnight", () => {
    const { "m/a": a } = run([
        { request: "late", ...served, at: 86_390 },
        { request: "late", status: 502, error: "upstream_error", at: 86_430 },
        { request: "yesterday", ...served, at: -30 },
        { request: "yesterday", status: 502, error: "upstream_error", at: 10 },
        { request: "tomorrow", final: true, status: 500, at: 86_410 },
    ]);
    assert.deepEqual(
        { ...a },
        {
            model: "m/a",
            ...outcome({
                final_requests: 1,
                final_2xx: 1,
                fallback_rescues: 1,
            }),
        },
    );
});

test("every final row counts, even when a request has several", () => {
    const { "m/a": a } = run([
        { request: "both", final: true, status: 503 },
        {
            request: "both",
            final: true,
            status: 429,
            provider: "pollinations",
        },
        // Conflicting finals across midnight: only today's counts.
        { request: "split", final: true, status: 200, at: -30 },
        { request: "split", final: true, status: 503, at: 30 },
    ]);
    assert.deepEqual(
        { ...a },
        {
            model: "m/a",
            ...outcome({
                final_requests: 3,
                before_4xx: 1,
                final_5xx: 2,
                accounts_before_4xx: 1,
                accounts_5xx: 1,
            }),
        },
    );
});

test("final outcomes count requests, and accounts count distinct known users", () => {
    const final = (request, status, user, provider) => ({
        request,
        final: true,
        status,
        user,
        provider,
    });
    const result = run([
        final("a1", 401, "u1"),
        final("a2", 403, "u1"),
        final("a3", 404, "u2"),
        final("a4", 400, "undefined"),
        final("b1", 402, "u1", "pollinations"),
        final("b2", 402, "u1", "pollinations"),
        final("c1", 499, "u3"),
        final("c2", 499, "u3"),
        final("d1", 500, "u1"),
        final("d2", 502, "u1"),
        final("d3", 504, ""),
        // A failed attempt is not an outcome.
        { request: "d4", status: 500, user: "u9" },
        final("d4", 200, "u9"),
        { ...final("p", 500, "u1"), model: "m/private", private: true },
    ]);
    assert.deepEqual(Object.keys(result), ["m/a"]);
    assert.deepEqual(
        { ...result["m/a"] },
        {
            model: "m/a",
            ...outcome({
                final_requests: 12,
                final_2xx: 1,
                after_4xx: 4,
                before_4xx: 2,
                final_499: 2,
                final_5xx: 3,
                accounts_after_4xx: 2,
                accounts_before_4xx: 1,
                accounts_499: 1,
                accounts_5xx: 1,
            }),
        },
    );
});

test("a safety fee's receipt is not a request", () => {
    const result = run([
        { request: "r1", ...served, fallback: false },
        { request: "r1", final: true, status: 200, type: "safety.scan" },
    ]);
    assert.deepEqual(result["m/a"].final_requests, 1);
});

test("a checker outage is not an image provider failure", () => {
    const result = run([
        {
            request: "check",
            type: "generate.image",
            final: true,
            status: 503,
            code: "safety_check_unavailable",
        },
        {
            request: "provider",
            type: "generate.image",
            final: true,
            status: 503,
            code: "upstream_error",
        },
    ]);
    assert.equal(result["m/a"].final_requests, 1);
    assert.equal(result["m/a"].final_5xx, 1);
});
