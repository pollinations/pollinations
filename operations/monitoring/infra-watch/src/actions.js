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
const DAY = 24 * 60 * 60 * 1000;
// Judged attempts remembered: several days of them.
const KEEP = 5000;
const RED = 0xe24b4a;
const GREEN = 0x639922;

export const keyOf = (run) => `${run.workflow_id}:${run.head_branch}`;
// A run attempt: a rerun is judged again.
const tag = (run) => `${run.id}:${run.run_attempt}`;

// `runs` are completed runs from GitHub's list. Keeps the runs from this
// repo (not a fork's own `main`), on a watched branch and event, that passed
// or failed and are not in `state.judged`, oldest completion first. The
// first check, with nothing judged, judges only each workflow's newest run.
// GitHub sometimes lists runs from days ago as if they were the newest, so
// failures from over a day before `state.latest`, the newest run ever listed,
// are skipped, and judged attempts are remembered when not listed.
export function pending(state, runs, repo) {
    const latest = [state.latest ?? "", ...runs.map((run) => run.updated_at)]
        .sort()
        .at(-1);
    const deciding = runs.filter(
        (run) =>
            run.head_repository?.full_name === repo &&
            EVENTS.has(run.event) &&
            BRANCHES.includes(run.head_branch) &&
            (run.conclusion === "success" ||
                (FAILED.has(run.conclusion) &&
                    Date.parse(run.updated_at) >= Date.parse(latest) - DAY)),
    );
    const newest = (run) =>
        deciding.every((r) => keyOf(r) !== keyOf(run) || r.id <= run.id);
    const judged =
        state.judged ?? deciding.filter((run) => !newest(run)).map(tag);
    const attempts = new Map();
    for (const [id, attempt] of judged.map((t) => t.split(":").map(Number)))
        attempts.set(id, Math.max(attempt, attempts.get(id) ?? 0));
    // A failure listed after the newer run that fixed it: judge that one again.
    const fixes = (run) =>
        run.conclusion === "success" &&
        run.run_attempt === attempts.get(run.id) &&
        run.id > (state.failing?.[keyOf(run)] ?? Infinity);
    return {
        todo: deciding
            .filter(
                (run) =>
                    run.run_attempt > (attempts.get(run.id) ?? 0) || fixes(run),
            )
            .sort((a, b) => a.updated_at.localeCompare(b.updated_at)),
        state: { ...state, judged, latest },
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
    const judged = [...(state.judged ?? []), tag(run)].slice(-KEEP);
    return { post, state: { ...state, judged, failing } };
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
