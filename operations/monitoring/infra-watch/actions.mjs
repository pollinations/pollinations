// Posts failed GitHub Actions runs on main and production to the infra-watch
// channel, through the heartbeat's webhook. GitHub Actions runs this every
// 5 minutes (.github/workflows/monitor-infra-watch-heartbeat.yml). Which
// workflows are failing lives in a small state file the workflow caches.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { apply, BRANCHES, card, keyOf, pending } from "./src/actions.js";
import { payload, send } from "./src/delivery.js";

const REPO = process.env.GITHUB_REPOSITORY ?? "pollinations/pollinations";
const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const STATE = process.env.ACTIONS_STATE ?? ".actions/state.json";
const webhook = process.env.DISCORD_WEBHOOK_URL;
if (!webhook) throw new Error("DISCORD_WEBHOOK_URL missing");

const github = async (path) => {
    const res = await fetch(`${API}/repos/${REPO}${path}`, {
        headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        },
        signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`${path} -> ${res.status}`);
    return res.json();
};

const state = await readFile(STATE, "utf8")
    .then(JSON.parse)
    .catch(() => ({}));

const runs = [];
for (const branch of BRANCHES) {
    const page = await github(
        `/actions/runs?branch=${branch}&status=completed&per_page=100`,
    );
    runs.push(...page.workflow_runs);
}

// The first failed job, or the run's own name when no job failed (a
// startup failure).
const failedJob = async (run) => {
    const { jobs } = await github(
        `/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
    ).catch(() => ({ jobs: [] }));
    return jobs.find((j) => j.conclusion === "failure")?.name;
};

// Cards go out in order; the first one Discord doesn't take stops the
// check, and the state saved leaves it unjudged, so the next check posts it
// again. The job then fails, so a broken webhook shows in Actions.
const { todo, state: start } = pending(state, runs, REPO);
let next = start;
let undelivered = null;
for (const run of todo) {
    const { post, state: after } = apply(next, run);
    if (post) {
        const job = post.conclusion === "success" ? null : await failedJob(run);
        if (!(await send(webhook, payload(card(run, job), [])))) {
            undelivered = keyOf(run);
            break;
        }
        console.log(`posted ${post.conclusion}: ${keyOf(run)}`);
    }
    next = after;
}

await mkdir(dirname(STATE), { recursive: true });
await writeFile(STATE, JSON.stringify(next));
const changed = JSON.stringify(next) !== JSON.stringify(state);
if (process.env.GITHUB_OUTPUT)
    await writeFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`, {
        flag: "a",
    });
console.log(`state=${JSON.stringify(next)}`);
if (undelivered) throw new Error(`Discord post failed: ${undelivered}`);
