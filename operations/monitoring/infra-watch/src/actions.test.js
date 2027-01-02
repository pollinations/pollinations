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
    run_attempt: 1,
    conclusion,
    updated_at: `2026-12-20T10:${String(at).padStart(2, "0")}:00Z`,
    html_url: `https://github.com/${REPO}/actions/runs/${id + 1}`,
    ...extra,
});

// One check over the runs GitHub lists then: the conclusions posted.
const check = (s, runs) => {
    const posted = [];
    const { todo, state } = pending(s.state, runs, REPO);
    s.state = state;
    for (const r of todo) {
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
        run_attempt: 2,
        updated_at: "2026-12-20T10:04:00Z",
    };
    assert.deepEqual(check(s, [rerun, older]), ["success"]);
});

test("a rerun passing an earlier failure leaves a newer one failing", () => {
    const s = { state: {} };
    check(s, [run("success", 1)]);
    const f20 = run("failure", 2);
    const f21 = run("failure", 3);
    assert.deepEqual(check(s, [f21, f20]), ["failure"]);
    const rerun = { ...f20, conclusion: "success", run_attempt: 2 };
    rerun.updated_at = "2026-12-20T10:04:00Z";
    assert.deepEqual(check(s, [f21, rerun]), []);
    const fixed = { ...f21, conclusion: "success", run_attempt: 2 };
    fixed.updated_at = "2026-12-20T10:05:00Z";
    assert.deepEqual(check(s, [fixed, rerun]), ["success"]);
});

test("a run listed late is still judged, whatever completed after it", () => {
    const s = { state: {} };
    const main = { head_branch: "main" };
    const ok = run("success", 1, main);
    check(s, [ok]);
    // production finished later but was read first; main's failure, at the
    // same second as another run, shows up only on the next check.
    check(s, [run("success", 3), ok]);
    const late = run("failure", 3, main);
    assert.deepEqual(check(s, [late, ok]), ["failure"]);
});

test("an old page from GitHub's list posts nothing", () => {
    const s = { state: {} };
    const main = { head_branch: "main" };
    const days = { updated_at: "2026-12-17T10:00:00Z" };
    // Production's oldest listed run is older than main's old page.
    const prod = run("success", 0);
    const older = run("failure", 0, { ...main, ...days });
    const ok = run("success", 1, main);
    const failed = run("failure", 2, main);
    check(s, [ok, prod]);
    assert.deepEqual(check(s, [failed, ok, prod]), ["failure"]);
    assert.deepEqual(check(s, [older]), []);
    assert.deepEqual(check(s, []), []);
    // The current list is back: the failure was already posted.
    assert.deepEqual(check(s, [failed, ok, prod]), []);
    const fixed = run("success", 3, main);
    assert.deepEqual(check(s, [fixed, failed, ok, prod]), ["success"]);
    assert.deepEqual(check(s, [older]), []);
    assert.deepEqual(check(s, [fixed, failed, ok, prod]), []);
});

test("a late rerun of an old failed run still recovers", () => {
    const s = { state: {} };
    check(s, [run("success", 1)]);
    const failed = run("failure", 2);
    assert.deepEqual(check(s, [failed]), ["failure"]);
    check(s, [
        run("success", 3, {
            workflow_id: 8,
            updated_at: "2026-12-26T10:00:00Z",
        }),
    ]);
    const rerun = { ...failed, conclusion: "success", run_attempt: 2 };
    rerun.updated_at = "2026-12-24T10:05:00Z";
    assert.deepEqual(check(s, [rerun]), ["success"]);
});

test("a failed attempt listed after its passing rerun posts nothing", () => {
    const s = { state: {} };
    check(s, [run("success", 1)]);
    const failed = run("failure", 2);
    const rerun = { ...failed, conclusion: "success", run_attempt: 2 };
    assert.deepEqual(check(s, [rerun]), []);
    assert.deepEqual(check(s, [failed]), []);
});

test("a failure listed after the newer run that fixed it recovers", () => {
    const s = { state: {} };
    check(s, [run("success", 1)]);
    const failed = run("failure", 2);
    const fixed = run("success", 3);
    assert.deepEqual(check(s, [fixed]), []);
    assert.deepEqual(check(s, [failed]), ["failure"]);
    assert.deepEqual(check(s, [fixed, failed]), ["success"]);
    assert.deepEqual(check(s, [fixed, failed]), []);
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
    const { todo: found } = pending({}, runs, REPO);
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
    const w = { runs: [], refuse: null, posts: [] };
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
            if (body.includes(w.refuse)) {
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
    // Two workflows fail in the same second; Discord takes only the first.
    const other = { workflow_id: 8, name: "Other" };
    w.runs = [run("failure", 2), run("failure", 2, other), ...w.runs];
    w.refuse = "Other";
    assert.equal(await once(), false);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(state)).failing), [
        "7:production",
    ]);
    w.refuse = null;
    assert.equal(await once(), true);
    assert.equal(await once(), true);
    assert.deepEqual(w.posts, [
        "❌ Action failed: Deploy / Cloudflare production",
        "❌ Action failed: Other",
    ]);
});
