import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { apply, card, pending } from "./actions.js";

const REPO = "pollinations/pollinations";
let id = 0;
// A completed run; `at` is the minute it completed.
const run = (conclusion, at, extra = {}) => ({
    id: ++id,
    name: "Deploy / Cloudflare production",
    workflow_id: 7,
    head_branch: "production",
    head_repository: { full_name: REPO },
    head_sha: "f4d4c9f105abcdef",
    event: "push",
    conclusion,
    updated_at: `2026-12-20T10:${String(at).padStart(2, "0")}:00Z`,
    html_url: `https://github.com/${REPO}/actions/runs/${id + 1}`,
    ...extra,
});

// One check over the runs GitHub lists then: the conclusions posted.
const check = (s, runs) => {
    const posted = [];
    for (const r of pending(s.state, runs, REPO)) {
        const next = apply(s.state, r);
        if (next.post) posted.push(next.post.conclusion);
        s.state = next.state;
    }
    return posted;
};

test("posts on the first failure and on recovery, not in between", () => {
    const s = { state: {} };
    const ok = run("success", 1);
    assert.deepEqual(check(s, [ok]), []);
    const f1 = run("failure", 2);
    assert.deepEqual(check(s, [f1, ok]), ["failure"]);
    // It fails again: silent. Cancelled runs decide nothing.
    const f2 = run("failure", 3);
    const c = run("cancelled", 4);
    assert.deepEqual(check(s, [c, f2, f1, ok]), []);
    assert.deepEqual(check(s, [run("success", 5), c, f2, f1, ok]), ["success"]);
    assert.deepEqual(s.state.failing, {});
});

test("a failure fixed between two checks still posts both cards", () => {
    const s = { state: {} };
    const ok = run("success", 1);
    check(s, [ok]);
    const broke = run("failure", 2);
    const fixed = run("success", 3);
    assert.deepEqual(check(s, [fixed, broke, ok]), ["failure", "success"]);
});

test("only a newer run or a rerun of the failing run recovers", () => {
    const s = { state: {} };
    const old = run("success", 1);
    const failed = run("failure", 2);
    check(s, [failed, old]);
    // While the failed run is rerun it leaves the completed list: the older
    // success shows as newest but was already judged.
    assert.deepEqual(check(s, [old]), []);
    // A rerun of an even older run passes: still failing.
    const older = { ...run("success", 3), id: failed.id - 5 };
    assert.deepEqual(check(s, [failed, older]), []);
    // The failed run itself passes on a rerun: recovered.
    const rerun = {
        ...failed,
        conclusion: "success",
        updated_at: "2026-12-20T10:04:00Z",
    };
    assert.deepEqual(check(s, [rerun, older]), ["success"]);
});

test("ignores forks, pull requests, issue bots and other branches", () => {
    const runs = [
        run("failure", 1, { head_repository: { full_name: "x/fork" } }),
        run("failure", 1, { event: "pull_request" }),
        run("failure", 1, { event: "issues" }),
        run("failure", 1, { head_branch: "feature" }),
        run("failure", 1, { head_branch: "main" }),
        run("success", 1),
        // An older failure, listed under the newer success.
        { ...run("failure", 0), id: 0 },
    ];
    // The first check judges each workflow's newest run only.
    const found = pending({}, runs, REPO);
    assert.deepEqual(
        found.map((r) => `${r.head_branch} ${r.conclusion}`),
        ["main failure", "production success"],
    );
});

test("card lists workflow, branch, failing job and run link", () => {
    const r = run("failure", 1);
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

test("a card Discord refuses fails the job and is posted next check", async (t) => {
    const w = { runs: [], refuse: false, posts: [] };
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => {
            body += chunk;
        });
        req.on("end", () => {
            res.setHeader("content-type", "application/json");
            if (req.url.includes("/jobs"))
                return res.end(
                    JSON.stringify({
                        jobs: [{ name: "deploy", conclusion: "failure" }],
                    }),
                );
            if (req.url.includes("/actions/runs"))
                return res.end(
                    JSON.stringify({
                        workflow_runs: req.url.includes("branch=production")
                            ? w.runs
                            : [],
                    }),
                );
            if (w.refuse) {
                res.statusCode = 400;
                return res.end("{}");
            }
            w.posts.push(JSON.parse(body).embeds[0].title);
            res.end(JSON.stringify({ id: "m" }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const state = join(await mkdtemp(join(tmpdir(), "actions-")), "s.json");
    const env = {
        ...process.env,
        GITHUB_API_URL: base,
        GITHUB_REPOSITORY: REPO,
        GITHUB_TOKEN: "t",
        ACTIONS_STATE: state,
        DISCORD_WEBHOOK_URL: `${base}/api/webhooks/1/x`,
        GITHUB_OUTPUT: "",
    };
    const script = fileURLToPath(new URL("../actions.mjs", import.meta.url));
    const once = () =>
        promisify(execFile)(process.execPath, [script], { env }).then(
            () => true,
            () => false,
        );

    w.runs = [run("success", 1)];
    assert.equal(await once(), true);
    w.runs = [run("failure", 2), ...w.runs];
    w.refuse = true;
    assert.equal(await once(), false);
    assert.deepEqual(JSON.parse(await readFile(state, "utf8")).failing, {});
    w.refuse = false;
    assert.equal(await once(), true);
    assert.deepEqual(w.posts, [
        "❌ Action failed: Deploy / Cloudflare production",
    ]);
});
