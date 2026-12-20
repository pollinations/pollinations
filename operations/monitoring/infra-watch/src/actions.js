// Failed GitHub Actions runs on main and production, for actions.mjs. Each
// workflow on each branch is failing or not, judged by its latest run that
// passed or failed: a card is posted when it starts failing and again when
// it recovers, never for the failures in between.

export const BRANCHES = ["main", "production"];
// Deploys, crons and publishes; not pull requests, nor bots run per issue.
const EVENTS = new Set([
    "push",
    "schedule",
    "workflow_dispatch",
    "workflow_run",
    "release",
]);
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const RED = 0xe24b4a;
const GREEN = 0x639922;

// `runs` are completed runs from GitHub's list, newest first. Runs from
// forks (a contributor's own `main`) and other events are left out.
// Returns the latest deciding run per "<workflow id>:<branch>".
export function latest(runs, repo) {
    const found = {};
    for (const run of runs) {
        if (run.head_repository?.full_name !== repo) continue;
        if (!EVENTS.has(run.event)) continue;
        if (!BRANCHES.includes(run.head_branch)) continue;
        if (run.conclusion !== "success" && !FAILED.has(run.conclusion))
            continue;
        found[`${run.workflow_id}:${run.head_branch}`] ??= run;
    }
    return found;
}

// `state.failing` maps a key to the run that opened it. Returns the runs to
// post as failed and as recovered, and the next state.
export function step(state, found) {
    const failing = { ...(state.failing ?? {}) };
    const failed = [];
    const recovered = [];
    for (const [key, run] of Object.entries(found)) {
        const bad = FAILED.has(run.conclusion);
        if (bad && !failing[key]) {
            failed.push(run);
            failing[key] = { runId: run.id };
        } else if (!bad && failing[key]) {
            recovered.push(run);
            delete failing[key];
        }
    }
    return { failed, recovered, state: { failing } };
}

// One card per run, a line per field, so people and agents can read it.
export function card(run, job) {
    const bad = FAILED.has(run.conclusion);
    const lines = [
        `workflow: ${run.name}`,
        `branch: ${run.head_branch}`,
        ...(bad ? [`job: ${job ?? "unknown"}`] : []),
        `event: ${run.event}`,
        `commit: ${run.head_sha.slice(0, 7)}`,
        `run: ${run.html_url}`,
    ];
    return {
        title: bad
            ? `❌ Action failed: ${run.name}`
            : `✅ Action recovered: ${run.name}`,
        text: lines.join("\n"),
        color: bad ? RED : GREEN,
    };
}
