import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
    chunk,
    enterWorkdir,
    legacyGithubNodeId,
    selectUsernameChanges,
    updateSql,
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
