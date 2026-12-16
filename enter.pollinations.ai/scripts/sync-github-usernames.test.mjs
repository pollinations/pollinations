import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
    chunk,
    enterWorkdir,
    legacyGithubNodeId,
    selectUsernameChanges,
    snapshotSql,
    snapshotUsers,
    updateSql,
    usernameUpdateError,
} from "./sync-github-usernames.mjs";

test("encodes a numeric GitHub account ID as its legacy global node ID", () => {
    assert.equal(legacyGithubNodeId(133474899), "MDQ6VXNlcjEzMzQ3NDg5OQ==");
});

test("selects only changed usernames from resolved GitHub users", () => {
    assert.deepEqual(
        selectUsernameChanges(
            [
                { githubId: 1, githubUsername: "unchanged" },
                { id: "owner", githubId: 2, githubUsername: "old-name" },
                { githubId: 3, githubUsername: "deleted-user" },
            ],
            [
                { githubId: 1, login: "unchanged" },
                { githubId: 2, login: "new-name" },
            ],
        ),
        [
            {
                id: "owner",
                githubId: 2,
                previousUsername: "old-name",
                githubUsername: "new-name",
            },
        ],
    );
});

test("keeps GraphQL requests within the requested batch size", () => {
    const batches = chunk(
        Array.from({ length: 101 }, (_, index) => index),
        100,
    );
    assert.deepEqual(
        batches.map((batch) => batch.length),
        [100, 1],
    );
});

test("runs Wrangler from the Enter service directory", () => {
    assert.match(enterWorkdir, /enter\.pollinations\.ai\/$/);
});

test("a snapshot can update only a still-matching account and username", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY, github_id INTEGER UNIQUE, github_username TEXT);
        INSERT INTO user VALUES ('owner', 2, 'old-name'), ('other', 3, NULL);`);
    const rename = {
        id: "owner",
        githubId: 2,
        previousUsername: "old-name",
        githubUsername: "new-name",
    };
    const apply = (change) =>
        db.prepare(updateSql({ ...rename, ...change })).run().changes;

    assert.equal(apply({ id: "recreated" }), 0);
    assert.equal(apply({ githubId: 4 }), 0);
    assert.equal(apply({ previousUsername: null }), 0);
    assert.equal(apply({}), 1);
    assert.equal(apply({ githubUsername: "stale" }), 0);
    assert.equal(
        apply({
            id: "other",
            githubId: 3,
            previousUsername: null,
            githubUsername: "first-login",
        }),
        1,
    );
    assert.deepEqual(
        db
            .prepare("SELECT github_username FROM user ORDER BY github_id")
            .all()
            .map((row) => row.github_username),
        ["new-name", "first-login"],
    );
    db.close();
});

test("only a fresh, complete snapshot with no quarantined rows can start a sync", () => {
    const db = new DatabaseSync(":memory:");
    db.function("toUnixTimestamp", (value) => value);
    db.function("now", () => 100000);
    db.exec(`CREATE TABLE d1_user(id TEXT, github_id INTEGER, github_username TEXT, synced_at INTEGER);
        CREATE TABLE d1_user_quarantine(id TEXT);
        INSERT INTO d1_user VALUES ('old', 1, 'old', 70000);`);
    const read = () => db.prepare(snapshotSql).all();
    assert.throws(() => snapshotUsers({ data: read() }), /stale/);
    db.exec(`INSERT INTO d1_user VALUES ('first', 2, 'one', 99999), ('second', 3, 'two', 99999),
        ('unlinked', NULL, NULL, 99999), ('earlier', 4, 'four', 99998);`);
    const data = read();
    assert.deepEqual(
        snapshotUsers({ data })
            .map((row) => row.id)
            .sort(),
        ["first", "second"],
    );
    assert.throws(
        () => snapshotUsers({ data: data.slice(0, 1), rows: 1 }),
        /Incomplete/,
    );
    db.exec("INSERT INTO d1_user_quarantine VALUES ('missing')");
    assert.throws(() => snapshotUsers({ data: read() }), /quarantined/);
    db.close();
});

test("Wrangler failures identify the cause without exposing raw output", () => {
    for (const [stderr, expected] of [
        ["D1_ERROR: database is overloaded", /overloaded/],
        ["Authentication error [code: 10000]", /permissions/],
        ["SQLITE_ERROR: no such column", /schema/],
        ["unknown", /^D1 username update failed$/],
    ]) {
        const error = usernameUpdateError({ stderr, stdout: "private-value" });
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, /private-value/);
    }
});
