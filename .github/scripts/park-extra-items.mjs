// Everyone gets the same attention: the oldest LIMIT open issues and PRs of a
// person are reviewed, and any newer ones wait with the WAITING label until
// one of those is merged or closed. Nothing is closed.

import { readFile } from "node:fs/promises";

export const LIMIT = 2;
export const LABEL = "WAITING";

const API = "https://api.github.com";
const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const PARK_NOTE = `Thanks for this! To give everyone the same attention, we review up to ${LIMIT} open issues or PRs per person at a time. This one is waiting until one of your earlier ones is merged or closed. It then moves up on its own, so there's nothing you need to do.`;

const hasLabel = (item, name) =>
    item.labels.some((label) => (label.name ?? label) === name);

// App submissions and publisher-access requests have their own queues.
export function isExempt(item) {
    return (
        TEAM.has(item.author_association) ||
        item.user.type === "Bot" ||
        hasLabel(item, "APP-SUBMISSION") ||
        item.title.startsWith("[App Submission]") ||
        item.title.startsWith("[Community Publisher Access]")
    );
}

// Search lags behind events: add the item that just opened, drop the one
// that just closed.
export function withEvent(items, event) {
    const item = event.issue ?? event.pull_request;
    if (!item) return items;
    const others = items.filter((other) => other.number !== item.number);
    return item.state === "open" ? [...others, item] : others;
}

export function plan(items, limit = LIMIT) {
    const counted = items
        .filter((item) => !isExempt(item))
        .sort(
            (a, b) =>
                a.created_at.localeCompare(b.created_at) || a.number - b.number,
        );
    const waiting = new Set(counted.slice(limit).map((item) => item.number));
    return {
        park: items.filter(
            (item) => waiting.has(item.number) && !hasLabel(item, LABEL),
        ),
        unpark: items.filter(
            (item) => !waiting.has(item.number) && hasLabel(item, LABEL),
        ),
    };
}

async function github(token, method, path, body) {
    const response = await fetch(`${API}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
        },
        body: body && JSON.stringify(body),
    });
    // 422 on label creation means it already exists.
    if (!response.ok && response.status !== 422)
        throw new Error(`${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
}

export async function run(env) {
    const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
    const event = env.GITHUB_EVENT_PATH
        ? JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"))
        : {};
    const author =
        env.AUTHOR || (event.issue ?? event.pull_request)?.user.login || "";
    if (!/^[A-Za-z0-9-]+(\[bot\])?$/.test(author))
        throw new Error("No valid author");
    const dryRun = env.DRY_RUN === "true";

    const query = encodeURIComponent(`repo:${repo} is:open author:${author}`);
    const found = await github(
        token,
        "GET",
        `/search/issues?q=${query}&per_page=100`,
    );
    const { park, unpark } = plan(withEvent(found.items, event));
    const list = (items) =>
        items.map((item) => `#${item.number}`).join(" ") || "none";
    console.log(
        `@${author}: park ${list(park)}, unpark ${list(unpark)}${dryRun ? " (dry run)" : ""}`,
    );
    if (dryRun) return;

    if (park.length)
        await github(token, "POST", `/repos/${repo}/labels`, {
            name: LABEL,
            color: "c5def5",
            description: `Waits for one of the author's first ${LIMIT} open issues or PRs`,
        });
    for (const item of park) {
        const path = `/repos/${repo}/issues/${item.number}`;
        await github(token, "POST", `${path}/labels`, { labels: [LABEL] });
        await github(token, "POST", `${path}/comments`, { body: PARK_NOTE });
    }
    for (const item of unpark)
        await github(
            token,
            "DELETE",
            `/repos/${repo}/issues/${item.number}/labels/${LABEL}`,
        );
}

if (import.meta.url === `file://${process.argv[1]}`) await run(process.env);
