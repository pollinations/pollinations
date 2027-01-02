import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// Run the actual window predicates with timestamps in seconds relative to now.
const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE events (start_time INTEGER, end_time INTEGER, response_status INTEGER);
    INSERT INTO events VALUES
        (-3700, -100, 504), -- one-hour timeout
        (-2160, -900, 500), -- 21-minute job, finished exactly at the lower bound
        (-920, -901, 502),  -- already outside the window
        (-15, -12, 200),
        (-10, -5, 503); -- exactly at the card update's upper bound
`);

function pipe(name) {
    return readFileSync(
        new URL(`../endpoints/${name}.pipe`, import.meta.url),
        "utf8",
    )
        .replaceAll("INTERVAL 2 HOUR", "7200")
        .replace(/now\(\) - interval least\(greatest\(.*? minute/g, "-900")
        .replaceAll(
            "toDateTime({{UInt32(incident_from, required=True)}})",
            "-1800",
        )
        .replaceAll(
            "toDateTime({{UInt32(window_from, required=True)}})",
            "-900",
        )
        .replaceAll(
            "toDateTime({{UInt32(window_until, required=True)}})",
            "-5",
        );
}

function statuses(predicate, columns = "") {
    return db
        .prepare(`SELECT response_status FROM (SELECT *${columns ? `, ${columns}` : ""} FROM events)
        WHERE ${predicate} ORDER BY response_status`)
        .all()
        .map((row) => row.response_status);
}

test("status and caller windows include long jobs when they finish", () => {
    for (const name of ["model_route_health", "infra_watch_callers"]) {
        const sql = pipe(name);
        const [, columns] = sql.match(/WITH\s+([\s\S]*?)\s+SELECT/);
        const [, filter] = sql.match(
            /WHERE (start_time [^\n]+\s+AND \w+ >= window_start)/,
        );
        const query = (by) =>
            statuses(
                filter,
                columns.replace("{{String(window_by, 'start')}}", `'${by}'`),
            );
        if (name === "model_route_health")
            assert.deepEqual(query("start"), [200, 503]);
        assert.deepEqual(query("end"), [200, 500, 503, 504]);
    }
});

test("incident totals retain earlier failures, but only new completions enter a card update", () => {
    const [accounts, routes] = pipe("infra_watch_model_sample").split(
        "UNION ALL",
    );
    const timing = (sql) =>
        sql.match(
            /WHERE (start_time [^\n]+\s+AND end_time >= \S+\s+AND end_time < \S+)/,
        )[1];
    const current = accounts.match(/countIf\((.*?)\) AS account_requests/)[1];
    assert.deepEqual(statuses(timing(accounts)), [200, 500, 502, 504]);
    assert.deepEqual(
        statuses(`${timing(accounts)} AND ${current}`),
        [200, 500, 504],
    );
    assert.deepEqual(statuses(timing(routes)), [200, 500, 504]);
});
