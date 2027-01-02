import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
    chunk,
    enterWorkdir,
    legacyGithubNodeId,
    loadUsers,
    selectUsernameChanges,
    snapshotUsers,
    syncSql,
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
                holderIds: [],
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
    assert.match(
        enterWorkdir.split(sep).join("/"),
        /enter\.pollinations\.ai\/$/,
    );
});

test("a snapshot can update only a still-matching account and username", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY, github_id INTEGER UNIQUE, github_username TEXT);
        CREATE UNIQUE INDEX user_github_username_unique ON user (lower(github_username));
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

// Runs the sync's statements for a snapshot and GitHub's current logins.
function sync(db, snapshot, githubUsers) {
    for (const change of selectUsernameChanges(snapshot, githubUsers))
        db.exec(syncSql(change).join("\n"));
    return db
        .prepare("SELECT github_username FROM user ORDER BY github_id")
        .all()
        .map((row) => row.github_username);
}

function usersDb(rows) {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY, github_id INTEGER UNIQUE, github_username TEXT);
        CREATE UNIQUE INDEX user_github_username_unique ON user (lower(github_username));`);
    for (const [id, githubId, githubUsername] of rows)
        db.prepare("INSERT INTO user VALUES (?, ?, ?)").run(
            id,
            githubId,
            githubUsername,
        );
    return db;
}

const snapshotOf = (rows) =>
    rows.map(([id, githubId, githubUsername]) => ({
        id,
        githubId,
        githubUsername,
    }));

test("a rename takes its login from a stale holder only when it applies", () => {
    const rows = [
        ["owner", 2, "old-name"],
        ["stale", 3, "New-Name"],
    ];
    const db = usersDb(rows);
    const outdated = snapshotOf(rows).map((user) =>
        user.id === "owner" ? { ...user, githubUsername: "outdated" } : user,
    );
    assert.deepEqual(sync(db, outdated, [{ githubId: 2, login: "new-name" }]), [
        "old-name",
        "New-Name",
    ]);
    assert.deepEqual(
        sync(db, snapshotOf(rows), [{ githubId: 2, login: "new-name" }]),
        ["new-name", null],
    );
    db.close();
});

test("rename chains and swaps in one run keep every login", () => {
    const rows = [
        ["a", 1, "alpha"],
        ["b", 2, "beta"],
        ["c", 3, "x"],
        ["d", 4, "y"],
    ];
    const db = usersDb(rows);
    assert.deepEqual(
        sync(db, snapshotOf(rows), [
            { githubId: 1, login: "beta" },
            { githubId: 2, login: "gamma" },
            { githubId: 3, login: "y" },
            { githubId: 4, login: "x" },
        ]),
        ["beta", "gamma", "y", "x"],
    );
    db.close();
});

test("a login a newer sign-in took after the export stays with it", () => {
    // Exported: A had "old". Since then A signed in as "new", then B took
    // "new" on GitHub and signed in, which cleared A.
    const db = usersDb([
        ["a", 1, null],
        ["b", 2, "new"],
    ]);
    const snapshot = snapshotOf([
        ["a", 1, "old"],
        ["b", 2, "bee"],
    ]);
    assert.deepEqual(sync(db, snapshot, [{ githubId: 1, login: "new" }]), [
        null,
        "new",
    ]);
    db.close();
});

test("a username update needs the unique index instead of scanning", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
        "CREATE TABLE user(id TEXT PRIMARY KEY, github_id INTEGER UNIQUE, github_username TEXT);",
    );
    const change = {
        id: "a",
        githubId: 1,
        previousUsername: "alpha",
        githubUsername: "beta",
    };
    assert.throws(() => db.exec(updateSql(change)), /no such index/);
    db.close();
});

test("username writes require the newest snapshot to be complete and fresh", () => {
    const db = new DatabaseSync(":memory:");
    db.function("toUnixTimestamp", (value) => value);
    db.function("now", () => 100000);
    const pipe = readFileSync(
        new URL("../observability/pipes/current_d1_user.pipe", import.meta.url),
        "utf8",
    ).split("SQL >")[1];
    db.exec(`CREATE TABLE d1_user(id TEXT, github_id INTEGER, github_username TEXT, synced_at INTEGER, snapshot_rows INTEGER);
        CREATE VIEW current_d1_user AS ${pipe};
        INSERT INTO d1_user VALUES ('old', 1, 'old', 70000, 1);`);
    const snapshotSql = readFileSync(
        new URL(
            "../observability/endpoints/github_username_sync.pipe",
            import.meta.url,
        ),
        "utf8",
    )
        .split("SQL >")[1]
        .split("TYPE endpoint")[0];
    const read = () => db.prepare(snapshotSql).all();
    assert.throws(() => snapshotUsers({ data: read() }), /stale/);
    db.exec(`INSERT INTO d1_user VALUES ('first', 2, 'one', 99999, 3), ('second', 3, 'two', 99999, 3),
        ('unlinked', NULL, NULL, 99999, 3), ('earlier', 4, 'four', 99998, 1);`);
    const data = read();
    assert.deepEqual(Object.keys(data[0]).sort(), [
        "expected",
        "githubId",
        "githubUsername",
        "id",
        "syncedAt",
    ]);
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
    // A quarantined or delayed row leaves the newest upload short. Analytics
    // still see the previous snapshot, but username writes must stop.
    db.exec("INSERT INTO d1_user VALUES ('partial', 5, 'five', 100000, 2)");
    assert.equal(
        db.prepare("SELECT count(*) AS n FROM current_d1_user").get().n,
        3,
    );
    assert.throws(() => snapshotUsers({ data: read() }), /incomplete/);
    db.exec("INSERT INTO d1_user VALUES ('rest', 6, 'six', 100000, 2)");
    assert.equal(snapshotUsers({ data: read() }).length, 2);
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

test("username sync requires its dedicated Tinybird token", async () => {
    const saved = process.env.TINYBIRD_USERNAMES_READ_TOKEN;
    delete process.env.TINYBIRD_USERNAMES_READ_TOKEN;
    try {
        await assert.rejects(
            loadUsers(),
            /TINYBIRD_USERNAMES_READ_TOKEN is required/,
        );
    } finally {
        if (saved !== undefined)
            process.env.TINYBIRD_USERNAMES_READ_TOKEN = saved;
    }
});
