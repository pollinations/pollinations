import assert from "node:assert/strict";
import { test } from "node:test";
import { card, latest, step } from "./actions.js";

const REPO = "pollinations/pollinations";
let id = 0;
const run = (conclusion, extra = {}) => ({
    id: ++id,
    name: "Deploy / Cloudflare production",
    workflow_id: 7,
    head_branch: "production",
    head_repository: { full_name: REPO },
    head_sha: "f4d4c9f105abcdef",
    event: "push",
    conclusion,
    html_url: `https://github.com/${REPO}/actions/runs/${id + 1}`,
    ...extra,
});

test("posts on the first failure and on recovery, not in between", () => {
    // Newest first, as GitHub lists them.
    let s = {};
    const seen = (...runs) => {
        const next = step(s, latest(runs, REPO));
        s = next.state;
        return [next.failed.length, next.recovered.length];
    };
    assert.deepEqual(seen(run("success")), [0, 0]);
    assert.deepEqual(seen(run("failure"), run("success")), [1, 0]);
    // Every hour it fails again: silent. Cancelled runs decide nothing.
    assert.deepEqual(seen(run("cancelled"), run("failure")), [0, 0]);
    assert.deepEqual(seen(run("success"), run("failure")), [0, 1]);
    assert.deepEqual(s, { failing: {} });
});

test("ignores forks, pull requests, issue bots, other branches and judges each branch", () => {
    const found = latest(
        [
            run("failure", { head_repository: { full_name: "x/fork" } }),
            run("failure", { event: "pull_request" }),
            run("failure", { event: "issues" }),
            run("failure", { head_branch: "feature" }),
            run("failure", { head_branch: "main" }),
            run("success"),
        ],
        REPO,
    );
    assert.deepEqual(Object.keys(found), ["7:main", "7:production"]);
    assert.equal(found["7:production"].conclusion, "success");
});

test("card lists workflow, branch, failing job and run link", () => {
    const r = run("failure");
    const c = card(r, "deploy (gen)");
    assert.equal(c.title, "❌ Action failed: Deploy / Cloudflare production");
    assert.equal(
        c.text,
        [
            "workflow: Deploy / Cloudflare production",
            "branch: production",
            "job: deploy (gen)",
            "event: push",
            "commit: f4d4c9f",
            `run: ${r.html_url}`,
        ].join("\n"),
    );
    assert.equal(card({ ...r, conclusion: "success" }).title.at(0), "✅");
});
