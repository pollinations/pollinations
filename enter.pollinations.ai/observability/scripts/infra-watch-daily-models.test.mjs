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
    aggregate("anyIf", (acc, value, cond) =>
        acc === null && cond ? value : acc,
    );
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
        error_message TEXT, private_model INTEGER)`);
    const insert = db.prepare(
        "INSERT INTO generation_event_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    const result = Object.fromEntries(
        db
            .prepare(sql)
            .all()
            .map((row) => [row.model, { ...row }]),
    );
    db.close();
    return result;
}

test("a rescue needs a real failed attempt, counted once per request", () => {
    const { "m/a": a } = run([
        // Primary skipped before any call (payment or rate limit).
        { request: "skipped", final: true, status: 200, fallback: true },
        // A full GPU queue handed to the next backend is capacity.
        { request: "spill", status: 503, error: "queue_full" },
        { request: "spill", final: true, status: 200, fallback: true },
        // An empty pool is an outage, even though it is a 503.
        { request: "outage", status: 503, error: "overloaded" },
        { request: "outage", final: true, status: 200, fallback: true },
        // Two failed attempts before the rescue count as one rescue.
        { request: "twice", status: 502, error: "upstream_error" },
        { request: "twice", status: 503, error: "overloaded" },
        { request: "twice", final: true, status: 200, fallback: true },
        // A spill followed by a real failure is still a rescue.
        { request: "spill-then-fail", status: 503, error: "queue_full" },
        { request: "spill-then-fail", status: 502, error: "upstream_error" },
        {
            request: "spill-then-fail",
            final: true,
            status: 200,
            fallback: true,
        },
        // A plain success.
        { request: "ok", final: true, status: 200 },
    ]);
    assert.equal(a.final_requests, 6);
    assert.equal(a.final_2xx, 6);
    assert.equal(a.fallback_rescues, 3);
});

test("a request is dated by its final row, with attempts across midnight", () => {
    const { "m/a": a } = run([
        {
            request: "late",
            final: true,
            status: 200,
            fallback: true,
            at: 86_390,
        },
        { request: "late", status: 502, error: "upstream_error", at: 86_430 },
        {
            request: "yesterday",
            final: true,
            status: 200,
            fallback: true,
            at: -30,
        },
        { request: "yesterday", status: 502, error: "upstream_error", at: 10 },
        { request: "tomorrow", final: true, status: 500, at: 86_410 },
    ]);
    assert.equal(a.final_requests, 1);
    assert.equal(a.fallback_rescues, 1);
    assert.equal(a.final_5xx, 0);
});

test("final outcomes and affected accounts come from final rows only", () => {
    const { "m/b": b, ...rest } = run([
        { request: "r1", model: "m/b", final: true, status: 500, user: "u1" },
        {
            request: "r2",
            model: "m/b",
            final: true,
            status: 500,
            user: "undefined",
        },
        { request: "r3", model: "m/b", status: 500, user: "u2" },
        {
            request: "r3",
            model: "m/b",
            final: true,
            status: 502,
            user: "u2",
            fallback: true,
        },
        {
            request: "r4",
            model: "m/b",
            final: true,
            status: 402,
            provider: "pollinations",
        },
        { request: "r5", model: "m/b", final: true, status: 499, user: "u3" },
        {
            request: "r6",
            model: "m/p",
            final: true,
            status: 500,
            private: true,
        },
    ]);
    assert.deepEqual(rest, {});
    assert.equal(b.final_requests, 5);
    assert.equal(b.final_5xx, 3);
    assert.equal(b.accounts_5xx, 2);
    assert.equal(b.before_4xx, 1);
    assert.equal(b.after_4xx, 0);
    assert.equal(b.final_499, 1);
    assert.equal(b.accounts_499, 1);
    assert.equal(b.fallback_rescues, 0);
});
