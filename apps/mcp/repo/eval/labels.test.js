// Fails when a gold path or anchor in questions.jsonl no longer exists in the
// checkout, so label rot is caught before it skews the eval.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { GITHUB_ITEM } from "../keys.js";

const root = new URL("../../../../", import.meta.url);
const questions = readFileSync(
    new URL("questions.jsonl", import.meta.url),
    "utf8",
)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test("every question has an id, slice and query; ids are unique", () => {
    const ids = new Set(questions.map((q) => q.id));
    assert.equal(ids.size, questions.length);
    for (const q of questions)
        assert.ok(q.slice && q.q && Array.isArray(q.gold), q.id);
});

test("every gold path exists and contains its anchor", () => {
    for (const q of questions)
        for (const { path, anchor, title } of q.gold) {
            // Issue and PR gold lives on GitHub, not in the checkout, and a
            // test must not need the network: check the label's shape, and that
            // its anchor is a phrase of the recorded title, which sync-index.js
            // puts first in the document. Whether the issue still exists is
            // checked by the eval run itself (a MISS).
            if (GITHUB_ITEM.test(path)) {
                assert.ok(
                    title?.includes(anchor),
                    `${q.id}: anchor not in title`,
                );
                continue;
            }
            const file = new URL(path, root);
            assert.ok(existsSync(file), `${q.id}: missing ${path}`);
            assert.ok(
                readFileSync(file, "utf8").includes(anchor),
                `${q.id}: anchor not in ${path}: ${anchor}`,
            );
        }
});

test("scoring counts rank, anchor-in-content and citation fields", async () => {
    const { scoreQuestion, summarize } = await import("./run.js");
    const question = {
        gold: [{ path: "a.ts", anchor: "needle" }],
        definition: true,
    };
    const hit = (path, content) => ({ path, content, revision: "r" });
    const good = scoreQuestion(question, [
        hit("b.ts", "x"),
        hit("a.ts", "a needle"),
    ]);
    assert.deepEqual(good, {
        recall5: true,
        passage10: true,
        rr: 0.5,
        top3: true,
        cited: true,
    });
    const bad = scoreQuestion(question, [hit("a.ts", "no match")]);
    assert.equal(bad.passage10, false);
    assert.equal(summarize([{ question, flags: good }])["mrr@10"], 0.5);
});
