// One item per person at a time: the oldest open issue or PR of each person
// gets the REVIEW label, and newer ones wait unlabelled. Once a day the next
// one gets the label if the active one was merged or closed, so people put
// their best work first. An issue and the PR that fixes it count as one.
// Nothing is closed.

import { readFile } from "node:fs/promises";

export const LIMIT = 1;
export const LABEL = "REVIEW";

const API = "https://api.github.com";
const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const PARK_NOTE =
    "Thanks for this! To give everyone the same attention, we review one open issue or PR per person at a time, oldest first. This one waits until your earlier one is merged or closed; then it gets the REVIEW label within a day, so there's nothing you need to do.";
// GitHub's closing keywords, as in "Fixes #123".
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+#(\d+)/gi;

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

// The open issue of the same person that a PR closes, if any.
export function fixedIssue(item, issueNumbers) {
    if (!item.pull_request) return undefined;
    for (const match of (item.body ?? "").matchAll(CLOSES)) {
        if (issueNumbers.has(Number(match[1]))) return Number(match[1]);
    }
    return undefined;
}

// Search lags behind events: add the item that just opened. Search results
// mark PRs with a pull_request key; a pull_request event payload does not.
export function withEvent(items, event) {
    const item = event.issue ?? event.pull_request;
    if (item?.state !== "open") return items;
    const others = items.filter((other) => other.number !== item.number);
    return [
        ...others,
        event.pull_request ? { ...item, pull_request: {} } : item,
    ];
}

export function plan(items, limit = LIMIT) {
    const counted = items.filter((item) => !isExempt(item));
    const issues = new Set(
        counted.filter((item) => !item.pull_request).map((item) => item.number),
    );
    const unit = (item) => fixedIssue(item, issues) ?? item.number;
    const activeUnits = new Set(
        counted
            .filter((item) => unit(item) === item.number)
            .sort(
                (a, b) =>
                    a.created_at.localeCompare(b.created_at) ||
                    a.number - b.number,
            )
            .slice(0, limit)
            .map((item) => item.number),
    );
    const isActive = (item) => activeUnits.has(unit(item));
    return {
        label: counted.filter(
            (item) => isActive(item) && !hasLabel(item, LABEL),
        ),
        // An earlier item that was reopened takes the label back.
        unlabel: counted.filter(
            (item) => !isActive(item) && hasLabel(item, LABEL),
        ),
        waiting: counted.filter((item) => !isActive(item)),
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

// A new item is labelled as it opens if it is the person's active one. Waiting
// items move up only in the daily run (no event), so a closed item frees its
// place the next day.
export async function run(env) {
    const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
    const dryRun = env.DRY_RUN === "true";
    const event = env.GITHUB_EVENT_PATH
        ? JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"))
        : {};
    const opened = event.issue ?? event.pull_request;
    // Search returns at most 1,000 results, 100 per page.
    async function search(query, state = "is:open") {
        const q = encodeURIComponent(`repo:${repo} ${state} ${query}`);
        const items = [];
        for (let page = 1; page <= 10; page++) {
            const { items: batch } = await github(
                token,
                "GET",
                `/search/issues?q=${q}&per_page=100&page=${page}`,
            );
            items.push(...batch);
            if (batch.length < 100) break;
        }
        return items;
    }

    async function settle(author, moveUp) {
        if (!/^[A-Za-z0-9-]+(\[bot\])?$/.test(author))
            throw new Error(`Invalid author: ${author}`);
        const items = withEvent(await search(`author:${author}`), event);
        const planned = plan(items);
        // On an opening, only the new item may get the label.
        const label = moveUp
            ? planned.label
            : planned.label.filter((item) => item.number === opened.number);
        const unlabel = moveUp ? planned.unlabel : [];
        const waits = planned.waiting.some(
            (item) => item.number === opened?.number,
        );
        const list = (some) =>
            some.map((item) => `#${item.number}`).join(" ") || "none";
        console.log(
            `@${author}: label ${list(label)}, unlabel ${list(unlabel)}${dryRun ? " (dry run)" : ""}`,
        );
        if (dryRun) return;
        if (label.length)
            await github(token, "POST", `/repos/${repo}/labels`, {
                name: LABEL,
                color: "0e8a16",
                description: "The author's one open issue or PR to review now",
            });
        for (const item of label)
            await github(
                token,
                "POST",
                `/repos/${repo}/issues/${item.number}/labels`,
                { labels: [LABEL] },
            );
        for (const item of unlabel)
            await github(
                token,
                "DELETE",
                `/repos/${repo}/issues/${item.number}/labels/${LABEL}`,
            );
        // Only the item just opened gets the note; an existing backlog
        // waits quietly instead of receiving one comment per item.
        if (waits)
            await github(
                token,
                "POST",
                `/repos/${repo}/issues/${opened.number}/comments`,
                { body: PARK_NOTE },
            );
    }

    if (opened) return settle(opened.user.login, false);
    if (env.AUTHOR) return settle(env.AUTHOR, true);
    // Daily: people whose labelled item closed lately have a next one to
    // move up. A manual run without an author settles everyone open.
    const since = new Date(Date.now() - 2 * 86_400_000)
        .toISOString()
        .slice(0, 10);
    const items =
        env.GITHUB_EVENT_NAME === "schedule"
            ? await search(`label:${LABEL} closed:>=${since}`, "is:closed")
            : await search("");
    const authors = items
        .filter((item) => !isExempt(item))
        .map((item) => item.user.login);
    for (const author of new Set(authors)) await settle(author, true);
}

if (import.meta.url === `file://${process.argv[1]}`) await run(process.env);
