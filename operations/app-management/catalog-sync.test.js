const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { catalogSnapshot } = require("../data-sync/app-catalog-to-tinybird.js");

test("catalog readers keep the previous directory until a whole snapshot arrives", () => {
    const pipe = resolve(
        __dirname,
        "../../enter.pollinations.ai/observability/pipes/current_app_directory.pipe",
    );
    const db = new DatabaseSync(":memory:");
    db.exec(
        "CREATE TABLE app_directory (snapshot_id INTEGER, snapshot_rows INTEGER, name TEXT)",
    );
    const insert = db.prepare("INSERT INTO app_directory VALUES (?, ?, ?)");
    const current = db.prepare(readFileSync(pipe, "utf8").split("SQL >")[1]);
    const names = () =>
        current
            .all()
            .map((row) => row.name)
            .sort();
    function upload(rows, id, limit = rows.length) {
        for (const line of catalogSnapshot(rows, id)
            .split("\n")
            .slice(0, limit)) {
            const row = JSON.parse(line);
            insert.run(row.snapshot_id, row.snapshot_rows, row.name);
        }
    }

    upload([{ name: "Old" }], 1);
    const next = [{ name: "A" }, { name: "B" }];
    upload(next, 2, 1);
    assert.deepEqual(names(), ["Old"]);
    upload(next, 3);
    assert.deepEqual(names(), ["A", "B"]);
    db.close();
});
