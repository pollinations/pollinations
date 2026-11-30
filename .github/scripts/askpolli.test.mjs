import assert from "node:assert/strict";
import test from "node:test";
import {
    buildMessages,
    questionFrom,
    targetOf,
    threadText,
} from "./askpolli.mjs";

test("the question is the asking text without the command", () => {
    assert.equal(
        questionFrom("issue_comment", {
            comment: { body: "!askpolli why does /models 401?" },
        }),
        "why does /models 401?",
    );
    assert.equal(
        questionFrom("issues", {
            issue: { title: "Broken key !askpolli", body: null },
        }),
        "Broken key",
    );
});

test("comments on a PR target the PR; issue comments target the issue", () => {
    assert.deepEqual(targetOf({ issue: { number: 7, pull_request: {} } }), {
        number: 7,
        isPull: true,
    });
    assert.deepEqual(targetOf({ issue: { number: 8 } }), {
        number: 8,
        isPull: false,
    });
    assert.deepEqual(targetOf({ pull_request: { number: 9 } }), {
        number: 9,
        isPull: true,
    });
});

test("deleted authors become @ghost instead of crashing the answer", () => {
    const [context] = buildMessages({
        repo: "pollinations/pollinations",
        target: { number: 11, isPull: false },
        item: { title: "Old bug", user: null, body: "Body" },
        comments: [{ user: null, body: "A note from a deleted account" }],
        asker: "elliot",
        question: "what changed?",
    });
    assert.match(context.content, /Author: @ghost/);
    assert.match(context.content, /@ghost: A note from a deleted account/);
});

test("a long thread keeps the newest comments within the context budget", () => {
    const comments = Array.from({ length: 30 }, (_, index) => ({
        user: { login: `user${index}` },
        body: "x".repeat(65_536),
    }));
    const thread = threadText(comments);
    assert.ok(thread.length <= 50_000);
    assert.match(thread, /user29/);
    assert.doesNotMatch(thread, /@user0:/);
});

test("one very long comment is shortened with an ellipsis", () => {
    const thread = threadText([
        { user: { login: "ana" }, body: "x".repeat(20_000) },
    ]);
    assert.ok(thread.length < 9_000);
    assert.ok(thread.endsWith("…"));
});

test("Polli gets the thread, the changed files and a trimmed diff, then the question", () => {
    const [context, ask] = buildMessages({
        repo: "pollinations/pollinations",
        target: { number: 9, isPull: true },
        item: { title: "Fix keys", user: { login: "ana" }, body: "Body" },
        comments: [{ user: { login: "bo" }, body: "Looks risky" }],
        files: [{ filename: "a.js", additions: 2, deletions: 1 }],
        diff: "x".repeat(25_000),
        asker: "elliot",
        question: "is this safe?",
    });
    assert.match(
        context.content,
        /pull request pollinations\/pollinations#9, not Discord/,
    );
    assert.match(context.content, /@bo: Looks risky/);
    assert.match(context.content, /a\.js \(\+2 -1\)/);
    assert.match(context.content, /Diff \(trimmed\)/);
    assert.ok(context.content.length < 21_000);
    assert.deepEqual(ask, {
        role: "user",
        content: "@elliot asks: is this safe?",
    });
});
