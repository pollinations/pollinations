// Failed GitHub Actions runs on main and production, for actions.mjs. Each
// workflow on each branch is failing or not: a card is posted when it starts
// failing and again when it recovers, never for the failures in between.
// Runs are judged in the order they completed, from where the last check
// stopped, so a failure fixed between two checks still gets both cards.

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

export const keyOf = (run) => `${run.workflow_id}:${run.head_branch}`;

// `runs` are completed runs from GitHub's list. Keeps the runs from this
// repo (not a fork's own `main`), on a watched branch and event, that passed
// or failed, which completed after `state.cursor`, oldest first. The first
// check, with no cursor, judges only each workflow's newest run.
export function pending(state, runs, repo) {
    const deciding = runs.filter(
        (run) =>
            run.head_repository?.full_name === repo &&
            EVENTS.has(run.event) &&
            BRANCHES.includes(run.head_branch) &&
            (run.conclusion === "success" || FAILED.has(run.conclusion)),
    );
    const newest = (run) =>
        deciding.every((r) => keyOf(r) !== keyOf(run) || r.id <= run.id);
    return deciding
        .filter((run) =>
            state.cursor ? run.updated_at > state.cursor : newest(run),
        )
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
}

// Judges one run: `post` is the run to post, if any, and `state` the next
// state, its cursor moved past this run. `state.failing` maps a key to the
// id of the run that opened it. Only that run passing on a rerun, or a newer
// run passing, recovers it; an older run's rerun does not.
export function apply(state, run) {
    const key = keyOf(run);
    const failing = { ...(state.failing ?? {}) };
    const bad = FAILED.has(run.conclusion);
    let post = null;
    if (bad && !failing[key]) {
        failing[key] = run.id;
        post = run;
    } else if (!bad && failing[key] && run.id >= failing[key]) {
        delete failing[key];
        post = run;
    }
    return { post, state: { cursor: run.updated_at, failing } };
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
