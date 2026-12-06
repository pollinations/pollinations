import assert from "node:assert/strict";
import test from "node:test";
import { statusText } from "./status.js";

const issue = {
    number: 20910,
    title: "restore low-cost triage tools in Discord Polli",
    state: "open",
    html_url: "https://github.com/pollinations/pollinations/issues/20910",
    user: { login: "fisventurous" },
    labels: [{ name: "enhancement" }, { name: "discord" }],
};

test("an open issue shows state, author and labels", () => {
    assert.equal(
        statusText({ item: issue, pull: null, checks: null, reviews: null }),
        "**#20910 restore low-cost triage tools in Discord Polli**\n" +
            "**Open Issue** · @fisventurous\n" +
            "Labels: #enhancement, #discord\n" +
            "<https://github.com/pollinations/pollinations/issues/20910>",
    );
});

test("a merged PR shows failing checks and the latest review per person", () => {
    const text = statusText({
        item: {
            ...issue,
            title: "fix: handle deleted authors",
            html_url: "https://github.com/pollinations/pollinations/pull/20924",
        },
        pull: { merged_at: "2026-11-30T18:00:00Z", draft: false },
        checks: [
            { name: "Test gen", status: "completed", conclusion: "success" },
            { name: "Lint", status: "completed", conclusion: "failure" },
            { name: "Test enter", status: "in_progress", conclusion: null },
        ],
        reviews: [
            { user: { login: "elliot" }, state: "CHANGES_REQUESTED" },
            { user: { login: "elliot" }, state: "APPROVED" },
            { user: { login: "ana" }, state: "COMMENTED" },
        ],
    });
    assert.match(text, /\*\*Merged PR\*\* · @fisventurous/);
    assert.match(text, /Checks: 1 passed, 1 failing: Lint, 1 pending/);
    assert.match(text, /Reviews: approved by @elliot/);
    assert.doesNotMatch(text, /@ana/);
});

test("deleted authors become @ghost, and missing numbers say so", () => {
    assert.match(
        statusText({
            item: { ...issue, user: null, labels: [] },
            pull: null,
            checks: null,
            reviews: null,
        }),
        /@ghost.*Labels: none/s,
    );
    assert.equal(
        statusText({ item: null }),
        "No issue or PR with that number in pollinations/pollinations.",
    );
});
