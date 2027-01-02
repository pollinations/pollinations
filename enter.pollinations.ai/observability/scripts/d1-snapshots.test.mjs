import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

for (const table of [
    "d1_user",
    "d1_account",
    "d1_apikey",
    "d1_session",
    "d1_community_model",
]) {
    test(`${table} exposes only the latest complete snapshot for 48 hours`, () => {
        const db = new DatabaseSync(":memory:");
        let now = 300000;
        db.function("now", () => now);
        db.function("toUnixTimestamp", (value) => value);
        db.exec(
            `CREATE TABLE ${table}(id INTEGER, synced_at INTEGER, snapshot_rows INTEGER)`,
        );
        const sql = readFileSync(
            new URL(`../pipes/current_${table}.pipe`, import.meta.url),
            "utf8",
        ).split("SQL >")[1];
        const query = db.prepare(sql);
        const ids = () =>
            query
                .all()
                .map((row) => row.id)
                .sort();
        db.exec(`INSERT INTO ${table} VALUES (1, 200000, 1), (2, 250000, 2)`);
        assert.deepEqual(ids(), [1]);
        db.exec(`INSERT INTO ${table} VALUES (3, 250000, 2)`);
        assert.deepEqual(ids(), [2, 3]);
        db.exec(`INSERT INTO ${table} VALUES (4, 290000, 1), (4, 290000, 1)`);
        assert.deepEqual(ids(), [2, 3]);
        now = 250000 + 48 * 3600 + 1;
        assert.deepEqual(ids(), []);
        db.close();
    });
}
