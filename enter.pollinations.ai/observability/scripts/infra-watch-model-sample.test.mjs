import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// Run the actual materialization and rollup with a fixed incident [10, 100)
// and current window [90, 100). Route diagnostics use the unchanged second SELECT.
function sql(path) {
    return readFileSync(new URL(`../${path}.pipe`, import.meta.url), "utf8")
        .split("SQL >")[1]
        .split("TYPE ")[0];
}

test("incident impact deduplicates across windows and includes late failures", () => {
    const db = new DatabaseSync(":memory:");
    db.function("toDateTime", (value) => value);
    db.aggregate("countIf", {
        start: 0,
        step: (count, matches) => count + (matches ? 1 : 0),
    });
    db.exec(`CREATE TABLE generation_event_v2(
        resolved_model_requested TEXT, start_time INTEGER, user_id TEXT,
        response_status INTEGER, is_final INTEGER, private_model INTEGER);
        CREATE VIEW infra_watch_model_failures AS
        ${sql("materializations/infra_watch_model_failures_mv")};
        INSERT INTO generation_event_v2 VALUES
            ('m', 9, 'before', 500, 1, 0),
            ('m', 10, 'history', 500, 1, 0),
            ('m', 11, 'repeat', 502, 1, 0),
            ('m', 13, 'retry', 503, 0, 0),
            ('m', 14, 'hidden', 500, 1, 1),
            ('other', 15, 'other', 500, 1, 0),
            ('m', 16, 'client', 429, 1, 0),
            ('m', 90, 'repeat', 500, 1, 0),
            ('m', 91, 'repeat', 503, 1, 0),
            ('m', 95, 'success', 200, 1, 0),
            ('m', 100, 'next', 500, 1, 0);`);
    const rollup = db.prepare(
        sql("endpoints/infra_watch_model_sample")
            .split("\n    UNION ALL")[0]
            .replace(/^\s*%/, "")
            .replace(/\{%.*?%\}/g, "")
            .replace("PREWHERE", "WHERE")
            .replace("WHERE is_final", "AND is_final")
            .replaceAll("{{String(model, required=True)}}", "'m'")
            .replaceAll("{{UInt32(window_from, required=True)}}", "90")
            .replaceAll("{{UInt32(window_until, required=True)}}", "100")
            .replaceAll("{{UInt32(incident_from, required=True)}}", "10"),
    );
    const before = rollup.get();
    assert.equal(before.overall_affected, 2);
    assert.equal(before.attempts, 3);
    assert.equal(before.failures, 2);
    assert.equal(before.callers, 2);
    assert.equal(before.failing_callers, 1);
    db.exec(
        "INSERT INTO generation_event_v2 VALUES ('m', 20, 'late', 500, 1, 0)",
    );
    assert.deepEqual({ ...rollup.get() }, { ...before, overall_affected: 3 });
    db.close();
});
