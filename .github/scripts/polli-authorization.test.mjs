import assert from "node:assert/strict";
import test from "node:test";

import { authorizePolli } from "./polli-authorization.mjs";

const founderIds = [5099901, 36901823];
const prOnlyIds = [34513273, 204561696, 182555207, 189873015, 228371309];
const comment = { body: "!askpolli explain this" };
const issue = { number: 1 };
const pull_request = { number: 1 };
const issueEvents = [
    ["issue_comment", { issue, comment }],
    [
        "issues",
        {
            action: "opened",
            issue: { ...issue, title: "!askpolli", body: null },
        },
    ],
    [
        "issues",
        {
            action: "assigned",
            issue: { ...issue, title: "Question", body: comment.body },
        },
    ],
];
const prEvents = [
    ["issue_comment", { issue: { ...issue, pull_request: {} }, comment }],
    ["pull_request_review_comment", { pull_request, comment }],
    ["pull_request_review", { pull_request, review: comment }],
];

function invoke(id, eventName, event, overrides = {}) {
    return authorizePolli({
        eventName,
        event: { sender: { id, login: "maintainer" }, ...event },
        actor: "maintainer",
        triggeringActor: "maintainer",
        ...overrides,
    });
}

test("both founders can ask on issues and pull requests", () => {
    for (const id of founderIds) {
        for (const [name, event] of [...issueEvents, ...prEvents]) {
            assert.equal(invoke(id, name, event), true);
        }
    }
});

test("PR-only users can ask on all PR events but never on issues", () => {
    for (const id of prOnlyIds) {
        for (const [name, event] of prEvents) {
            assert.equal(invoke(id, name, event), true);
        }
        for (const [name, event] of issueEvents) {
            assert.equal(invoke(id, name, event), false);
        }
    }
});

test("former operators and unknown users cannot ask on any event", () => {
    for (const id of [158852059, 74301576, 999]) {
        for (const [name, event] of [...issueEvents, ...prEvents]) {
            assert.equal(invoke(id, name, event), false);
        }
    }
});

test("rejects the retired write command and partial matches", () => {
    for (const body of ["!polli", "!askpolli,", "x!askpolli"]) {
        assert.equal(
            invoke(founderIds[0], "issue_comment", {
                issue,
                comment: { body },
            }),
            false,
        );
    }
});

test("rejects malformed identities, reruns by another actor and invalid targets", () => {
    const [name, event] = issueEvents[0];
    const id = founderIds[0];
    assert.equal(invoke(id, name, event, { actor: "other" }), false);
    assert.equal(invoke(id, name, event, { triggeringActor: "other" }), false);
    assert.equal(invoke(String(id), name, event), false);
    assert.equal(
        invoke(id, name, { ...event, sender: { login: "maintainer" } }),
        false,
    );
    assert.equal(invoke(id, name, { ...event, issue: {} }), false);
});
