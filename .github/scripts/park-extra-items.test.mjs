import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isExempt, LABEL, plan, run } from "./park-extra-items.mjs";

const NOW = Date.parse("2026-12-31T00:00:00Z");
const item = (number, day, extra = {}) => ({
    number,
    created_at: `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`,
    title: "Fix something",
    author_association: "CONTRIBUTOR",
    user: { login: "someone", id: 1, type: "User" },
    labels: [],
    closes: [],
    ...extra,
});
const pr = (number, day, closes = []) =>
    item(number, day, { pull_request: {}, closes });
const review = { labels: [{ name: LABEL }] };
const numbers = (items) => items.map((i) => i.number);
const settle = (items, quests = new Set()) => plan(items, quests, NOW);

test("labels only the oldest item and leaves the rest waiting", () => {
    const result = settle([item(5, 5), item(1, 1), item(3, 3)]);
    assert.deepEqual(numbers(result.label), [1]);
    assert.deepEqual(numbers(result.waiting), [3, 5]);
    assert.deepEqual(result.unlabel, []);
});

test("each person has their own queue", () => {
    const other = { user: { login: "other", id: 2, type: "User" } };
    const result = settle([item(1, 1), item(2, 2), item(3, 3, other)]);
    assert.deepEqual(numbers(result.label), [1, 3]);
});

test("the next item gets the label however long ago the active one closed", () => {
    const result = settle([item(3, 3), item(4, 4)]);
    assert.deepEqual(numbers(result.label), [3]);
});

test("a labelled item stays as is, and a reopened older one takes the label back", () => {
    assert.deepEqual(settle([item(1, 1, review), item(2, 2)]).label, []);
    const result = settle([item(1, 1), item(2, 2, review)]);
    assert.deepEqual(numbers(result.label), [1]);
    assert.deepEqual(numbers(result.unlabel), [2]);
});

test("an issue and the earliest PR that fixes it count as one", () => {
    const result = settle([
        item(1, 1),
        pr(2, 2, [1]),
        pr(3, 3, [1]),
        item(4, 4),
    ]);
    assert.deepEqual(numbers(result.label), [1, 2]);
    assert.deepEqual(numbers(result.waiting), [3, 4]);
});

test("a PR that fixes a newer issue and the oldest one is paired with the oldest", () => {
    const result = settle([item(1, 1), item(2, 2), pr(3, 3, [2, 1])]);
    assert.deepEqual(numbers(result.label), [1, 3]);
});

test("a new PR for a waiting issue moves up with it", () => {
    // #1 closed; #2 waited unlabelled and #3 now fixes it.
    const result = settle([item(2, 2), pr(3, 3, [2]), item(4, 4)]);
    assert.deepEqual(numbers(result.label), [2, 3]);
});

test("an oldest PR is paired with the issue it fixes", () => {
    const result = settle([pr(1, 1, [3]), item(2, 2), item(3, 3)]);
    assert.deepEqual(numbers(result.label), [1, 3]);
});

test("quest work is exempt: a QUEST item or a PR that closes a QUEST issue", () => {
    const quest = item(1, 1, { labels: [{ name: "QUEST" }] });
    const result = settle([quest, pr(2, 2, [99]), item(3, 3)], new Set([99]));
    assert.deepEqual(numbers(result.label), [3]);
    assert.deepEqual(result.waiting, []);
    const nowQuest = settle(
        [pr(1, 1, [99]), item(2, 2)].map((i) => ({ ...i, ...review })),
        new Set([99]),
    );
    assert.deepEqual(numbers(nowQuest.unlabel), [1]);
});

test("app submissions, publisher access, team and bots are exempt", () => {
    const none = new Set();
    const exempt = [
        item(1, 1, { labels: [{ name: "APP-SUBMISSION" }] }),
        item(1, 1, { title: "[community model publisher access]: me" }),
        item(1, 1, { author_association: "MEMBER" }),
        item(1, 1, {
            user: { login: "ElliotEtag", id: 36901823, type: "User" },
        }),
        item(1, 1, { user: { login: "x[bot]", id: 3, type: "Bot" } }),
    ];
    for (const i of exempt) assert.ok(isExempt(i, none), i.title);
    assert.ok(!isExempt(item(1, 1), none));
});

test("an item waiting more than 30 days is closed", () => {
    const result = settle([
        item(1, 1, { created_at: "2026-11-01T00:00:00Z" }),
        item(2, 1, { created_at: "2026-11-30T00:00:00Z" }),
        item(3, 1, { created_at: "2026-12-02T00:00:00Z" }),
    ]);
    assert.deepEqual(numbers(result.close), [2]);
    assert.deepEqual(numbers(result.waiting), [3]);
    // An active item is never closed, however old.
    assert.deepEqual(
        settle([item(1, 1, { created_at: "2026-01-01T00:00:00Z" })]).close,
        [],
    );
});

// A tiny GitHub stand-in: answers the reads, records the writes.
async function runWith(open, event, failWrites = false) {
    const writes = [];
    globalThis.fetch = async (url, { method }) => {
        const path = url.replace("https://api.github.com", "");
        if (method !== "GET" && path !== "/graphql") {
            writes.push(`${method} ${path}`);
            return new Response("{}", { status: failWrites ? 422 : 200 });
        }
        const json =
            path === "/graphql"
                ? {
                      data: {
                          repository: Object.fromEntries(
                              open
                                  .filter((i) => i.pull_request)
                                  .map((i) => [
                                      `p${i.number}`,
                                      {
                                          closingIssuesReferences: {
                                              nodes: [],
                                          },
                                      },
                                  ]),
                          ),
                      },
                  }
                : path.includes("labels=QUEST")
                  ? []
                  : open;
        assert.ok(!path.includes("/search/"), "no Search API");
        return Response.json(json, { status: 200 });
    };
    const eventPath = join(tmpdir(), `park-event-${process.pid}.json`);
    await writeFile(eventPath, JSON.stringify(event));
    await run(
        {
            GITHUB_TOKEN: "t",
            GITHUB_REPOSITORY: "o/r",
            GITHUB_EVENT_PATH: eventPath,
        },
        NOW,
    );
    return writes;
}

test("a reopen event moves the label back and removes it first", async () => {
    const reopened = item(1, 1);
    const writes = await runWith([reopened, item(2, 2, review)], {
        issue: reopened,
    });
    assert.deepEqual(writes, [
        `DELETE /repos/o/r/issues/2/labels/${LABEL}`,
        "POST /repos/o/r/issues/1/labels",
    ]);
});

test("a new item that waits gets one note", async () => {
    const opened = item(2, 2);
    const writes = await runWith([item(1, 1, review), opened], {
        issue: opened,
    });
    assert.deepEqual(writes, ["POST /repos/o/r/issues/2/comments"]);
});

test("a failed write fails the run", async () => {
    const opened = item(1, 1);
    await assert.rejects(runWith([opened], { issue: opened }, true), /422/);
});
