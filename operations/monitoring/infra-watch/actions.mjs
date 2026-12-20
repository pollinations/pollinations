// Posts failed GitHub Actions runs on main and production to the infra-watch
// channel, through the heartbeat's webhook. GitHub Actions runs this every
// 5 minutes (.github/workflows/monitor-infra-watch-heartbeat.yml). Which
// workflows are failing lives in a small state file the workflow caches.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { BRANCHES, card, latest, step } from "./src/actions.js";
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

const next = step(state, latest(runs, REPO));
// A card Discord didn't take keeps that workflow's old state, so the next
// run posts it again.
for (const run of [...next.failed, ...next.recovered]) {
    const key = `${run.workflow_id}:${run.head_branch}`;
    const job = run.conclusion === "success" ? null : await failedJob(run);
    if (await send(webhook, payload(card(run, job), []))) continue;
    console.error(`post failed: ${key}`);
    if (state.failing?.[key]) next.state.failing[key] = state.failing[key];
    else delete next.state.failing[key];
}

await mkdir(dirname(STATE), { recursive: true });
await writeFile(STATE, JSON.stringify(next.state));
const changed = JSON.stringify(next.state) !== JSON.stringify(state);
if (process.env.GITHUB_OUTPUT)
    await writeFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`, {
        flag: "a",
    });
console.log(
    `failed=${next.failed.length} recovered=${next.recovered.length} state=${JSON.stringify(next.state)}`,
);
