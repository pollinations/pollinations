import assert from "node:assert/strict";
import { test } from "node:test";
import { isExempt, LABEL, plan, withEvent } from "./park-extra-items.mjs";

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
const numbers = (items) => items.map((i) => i.number);

test("parks everything after the two oldest", () => {
    const result = plan([item(5, 5), item(1, 1), item(3, 3), item(2, 2)]);
    assert.deepEqual(numbers(result.park), [5, 3]);
    assert.deepEqual(result.unpark, []);
});

test("unparks an item once an earlier one is gone", () => {
    const parked = { labels: [{ name: LABEL }] };
    const result = plan([item(2, 2), item(3, 3, parked), item(4, 4, parked)]);
    assert.deepEqual(result.park, []);
    assert.deepEqual(numbers(result.unpark), [3]);
});

test("exempt items neither count nor get parked", () => {
    const submission = item(1, 1, { labels: [{ name: "APP-SUBMISSION" }] });
    const access = item(2, 2, {
        title: "[Community Publisher Access]: me",
    });
    const result = plan([submission, access, item(3, 3), item(4, 4)]);
    assert.deepEqual(result.park, []);
});

test("isExempt covers the team and bots", () => {
    assert.ok(isExempt(item(1, 1, { author_association: "MEMBER" })));
    assert.ok(isExempt(item(1, 1, { user: { type: "Bot" } })));
    assert.ok(!isExempt(item(1, 1)));
});

test("withEvent fills in search lag", () => {
    const opened = item(9, 9);
    assert.deepEqual(
        numbers(withEvent([item(1, 1)], { issue: opened })),
        [1, 9],
    );
    const closed = { ...item(1, 1), state: "closed" };
    assert.deepEqual(
        numbers(withEvent([item(1, 1), item(2, 2)], { pull_request: closed })),
        [2],
    );
});
