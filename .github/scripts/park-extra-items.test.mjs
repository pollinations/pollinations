import assert from "node:assert/strict";
import { test } from "node:test";
import {
    fixedIssue,
    isExempt,
    LABEL,
    plan,
    withEvent,
} from "./park-extra-items.mjs";

const item = (number, day, extra = {}) => ({
    number,
    created_at: `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`,
    title: "Fix something",
    author_association: "CONTRIBUTOR",
    user: { type: "User" },
    labels: [],
    state: "open",
    ...extra,
});
const pr = (number, day, body) => item(number, day, { pull_request: {}, body });
const review = { labels: [{ name: LABEL }] };
const numbers = (items) => items.map((i) => i.number);

test("labels only the oldest item and leaves the rest waiting", () => {
    const result = plan([item(5, 5), item(1, 1), item(3, 3)]);
    assert.deepEqual(numbers(result.label), [1]);
    assert.deepEqual(numbers(result.waiting), [5, 3]);
    assert.deepEqual(result.unlabel, []);
});

test("the next item gets the label once the active one is gone", () => {
    const result = plan([item(3, 3), item(4, 4)]);
    assert.deepEqual(numbers(result.label), [3]);
});

test("a labelled item stays as is, and a reopened older one takes the label", () => {
    assert.deepEqual(plan([item(1, 1, review), item(2, 2)]).label, []);
    const result = plan([item(1, 1), item(2, 2, review)]);
    assert.deepEqual(numbers(result.label), [1]);
    assert.deepEqual(numbers(result.unlabel), [2]);
});

test("an issue and the PR that fixes it count as one", () => {
    const items = [
        item(1, 1),
        pr(2, 2, "Fixes #1"),
        item(3, 3),
        pr(4, 4, "closes: #3"),
    ];
    const result = plan(items);
    assert.deepEqual(numbers(result.label), [1, 2]);
    assert.deepEqual(numbers(result.waiting), [3, 4]);
});

test("fixedIssue only follows the author's own open issues", () => {
    const issues = new Set([7]);
    assert.equal(fixedIssue(pr(9, 9, "Resolves #7"), issues), 7);
    assert.equal(fixedIssue(pr(9, 9, "Fixes #8"), issues), undefined);
    assert.equal(
        fixedIssue(item(9, 9, { body: "Fixes #7" }), issues),
        undefined,
    );
});

test("exempt items neither count nor get the label", () => {
    const submission = item(1, 1, { labels: [{ name: "APP-SUBMISSION" }] });
    const access = item(2, 2, { title: "[Community Publisher Access]: me" });
    const result = plan([submission, access, item(3, 3)]);
    assert.deepEqual(numbers(result.label), [3]);
    assert.deepEqual(result.waiting, []);
});

test("isExempt covers the team and bots", () => {
    assert.ok(isExempt(item(1, 1, { author_association: "MEMBER" })));
    assert.ok(isExempt(item(1, 1, { user: { type: "Bot" } })));
    assert.ok(!isExempt(item(1, 1)));
});

test("withEvent adds a just-opened item that search has not indexed yet", () => {
    assert.deepEqual(
        numbers(withEvent([item(1, 1)], { issue: item(9, 9) })),
        [1, 9],
    );
    const [, opened] = withEvent([item(1, 1)], { pull_request: item(9, 9) });
    assert.ok(opened.pull_request, "an event PR is marked as a PR");
});
