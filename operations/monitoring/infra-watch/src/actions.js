// Failed GitHub Actions runs on main and production, for actions.mjs. Each
// workflow on each branch is failing or not: a card is posted when it starts
// failing and again when it recovers, never for the failures in between.
// Every run attempt is judged once, in the order they completed, so a
// failure fixed between two checks still gets both cards.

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
// A run attempt: a rerun is judged again.
const tag = (run) => `${run.id}:${run.run_attempt}`;

// `runs` are completed runs from GitHub's list. Keeps the runs from this
// repo (not a fork's own `main`), on a watched branch and event, that passed
// or failed and are not in `state.judged`, oldest completion first. The
// first check, with nothing judged, judges only each workflow's newest run.
// `state.judged` keeps only attempts GitHub still lists.
export function pending(state, runs, repo) {
    const listed = new Set(runs.map(tag));
    const deciding = runs.filter(
        (run) =>
            run.head_repository?.full_name === repo &&
            EVENTS.has(run.event) &&
            BRANCHES.includes(run.head_branch) &&
            (run.conclusion === "success" || FAILED.has(run.conclusion)),
    );
    const newest = (run) =>
        deciding.every((r) => keyOf(r) !== keyOf(run) || r.id <= run.id);
    const judged = state.judged
        ? state.judged.filter((t) => listed.has(t))
        : deciding.filter((run) => !newest(run)).map(tag);
    return {
        todo: deciding
            .filter((run) => !judged.includes(tag(run)))
            .sort((a, b) => a.updated_at.localeCompare(b.updated_at)),
        state: { ...state, judged },
    };
}

// Judges one run: `post` is the run to post, if any, and `state` the next
// state, with the run judged. `state.failing` maps a key to the id of its
// newest failed run: only that run passing on a rerun, or a newer run
// passing, recovers it.
export function apply(state, run) {
    const key = keyOf(run);
    const failing = { ...(state.failing ?? {}) };
    const bad = FAILED.has(run.conclusion);
    let post = null;
    if (bad) {
        if (!failing[key]) post = run;
        failing[key] = Math.max(failing[key] ?? 0, run.id);
    } else if (failing[key] && run.id >= failing[key]) {
        delete failing[key];
        post = run;
    }
    const judged = [...(state.judged ?? []), tag(run)];
    return { post, state: { judged, failing } };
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
