// One item per person at a time: the oldest open issue or PR of each person
// gets the REVIEW label, and newer ones wait unlabelled. A daily run checks
// every open item, so the next one gets the label within a day of the active
// one being merged or closed. An issue and the earliest PR that fixes it count
// as one. An item still waiting 30 days after it was opened is closed.

import { readFile } from "node:fs/promises";

export const LABEL = "REVIEW";
const API = "https://api.github.com";
const CLOSE_AFTER_MS = 30 * 86_400_000;
const TEAM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// GitHub lists some of the team as Contributor; same as TEAM_IDS in
// apps/agents/weaver/organizer.py.
const TEAM_IDS = new Set([5099901, 36901823, 74301576, 158852059, 34513273]);
const PUBLISHER_ACCESS = /^\[Community(?: Model)? Publisher Access\]/i;
const WAIT_NOTE =
    "Thanks for this! To give everyone the same attention, we review one open issue or PR per person at a time, oldest first. This one waits until your earlier one is merged or closed; then it gets the REVIEW label within a day, so there's nothing you need to do. [How it works](https://github.com/pollinations/pollinations/blob/main/CONTRIBUTING.md#one-open-item-at-a-time)";
const CLOSE_NOTE =
    "Thanks for this! We review one open issue or PR per person at a time, and this one has waited 30 days behind your earlier one, so we're closing it to keep the queue short. Feel free to open it again once your earlier one is merged or closed. [How it works](https://github.com/pollinations/pollinations/blob/main/CONTRIBUTING.md#one-open-item-at-a-time)";

const hasLabel = (item, name) =>
    item.labels.some((label) => label.name === name);
// Quests that take several entries ask for "Part of #N" so a merge leaves
// the quest open.
const partOf = (body) =>
    [...(body ?? "").matchAll(/\bpart of #(\d+)/gi)].map((m) => Number(m[1]));

// The team, bots, app submissions, publisher-access requests and quest work
// (a QUEST item, a PR that closes a QUEST issue, or an entry that is "Part
// of" an open one) have their own queues. quests: QUEST number -> state.
export function isExempt(item, quests) {
    return (
        TEAM.has(item.author_association) ||
        TEAM_IDS.has(item.user.id) ||
        item.user.type === "Bot" ||
        hasLabel(item, "APP-SUBMISSION") ||
        hasLabel(item, "QUEST") ||
        item.closes.some((number) => quests.has(number)) ||
        partOf(item.body).some((number) => quests.get(number) === "open") ||
        PUBLISHER_ACCESS.test(item.title)
    );
}

// The oldest item, plus the earliest PR that fixes it or the issue it fixes.
function activeOf(items) {
    const [oldest] = items;
    const partner = oldest.pull_request
        ? items.find((i) => !i.pull_request && oldest.closes.includes(i.number))
        : items.find((i) => i.pull_request && i.closes.includes(oldest.number));
    return new Set([oldest, partner]);
}

// items: open issues and PRs, each with `closes` (issue numbers a PR closes).
export function plan(items, quests, now) {
    const queues = new Map();
    for (const item of items
        .filter((i) => !isExempt(i, quests))
        .sort(
            (a, b) =>
                a.created_at.localeCompare(b.created_at) || a.number - b.number,
        )) {
        const login = item.user.login;
        queues.set(login, [...(queues.get(login) ?? []), item]);
    }
    const result = { label: [], unlabel: [], close: [], waiting: [] };
    // An item that became exempt (e.g. it now closes a quest) gives the label up.
    result.unlabel = items.filter(
        (i) => isExempt(i, quests) && hasLabel(i, LABEL),
    );
    for (const queue of queues.values()) {
        const active = activeOf(queue);
        for (const item of queue) {
            const labelled = hasLabel(item, LABEL);
            if (active.has(item)) {
                if (!labelled) result.label.push(item);
                continue;
            }
            if (labelled) result.unlabel.push(item);
            if (now - Date.parse(item.created_at) > CLOSE_AFTER_MS)
                result.close.push(item);
            else result.waiting.push(item);
        }
    }
    return result;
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
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
    const data = response.status === 204 ? null : await response.json();
    if (data?.errors)
        throw new Error(`${path}: ${JSON.stringify(data.errors)}`);
    return data;
}

// Every event run settles only the person who opened the item; a daily run
// (or a manual run without an author) settles everyone.
export async function run(env, now = Date.now()) {
    const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
    const dryRun = env.DRY_RUN === "true";
    const event = env.GITHUB_EVENT_PATH
        ? JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"))
        : {};
    const opened = event.issue ?? event.pull_request;
    const author = opened?.user.login ?? env.AUTHOR;
    const list = async (query) => {
        const items = [];
        for (let page = 1; ; page++) {
            const batch = await github(
                token,
                "GET",
                `/repos/${repo}/issues?${query}&sort=created&direction=asc&per_page=100&page=${page}`,
            );
            items.push(...batch);
            // An item reopened mid-listing shifts the pages; keep one copy.
            if (batch.length < 100)
                return [...new Map(items.map((i) => [i.number, i])).values()];
        }
    };
    const open = await list(
        `state=open${author ? `&creator=${encodeURIComponent(author)}` : ""}`,
    );
    const quests = new Map(
        (await list("state=all&labels=QUEST")).map((i) => [i.number, i.state]),
    );
    const closes = await closingIssues(
        token,
        repo,
        open.filter((i) => i.pull_request).map((i) => i.number),
    );
    const planned = plan(
        open.map((i) => ({ ...i, closes: closes.get(i.number) ?? [] })),
        quests,
        now,
    );
    // Pages can shift while listing everyone, hiding an item; confirm each
    // closure on the author's own listing before acting on it.
    if (!author) {
        const confirmed = new Set();
        for (const login of new Set(planned.close.map((i) => i.user.login))) {
            const own = await run(
                { ...env, AUTHOR: login, DRY_RUN: "true" },
                now,
            );
            for (const i of own.close) confirmed.add(i.number);
        }
        planned.close = planned.close.filter((i) => confirmed.has(i.number));
    }

    const nums = (items) =>
        items.map((i) => `#${i.number}`).join(" ") || "none";
    const people = new Set(
        [...planned.waiting, ...planned.close].map((i) => i.user.login),
    );
    console.log(
        `${author ? `@${author}` : "everyone"}: label ${nums(planned.label)}; unlabel ${nums(planned.unlabel)}; close ${nums(planned.close)}; ${planned.waiting.length} waiting, ${people.size} people with items waiting or closing${dryRun ? " (dry run)" : ""}`,
    );
    if (dryRun) return planned;

    const issue = (item) => `/repos/${repo}/issues/${item.number}`;
    for (const item of planned.unlabel)
        await github(token, "DELETE", `${issue(item)}/labels/${LABEL}`);
    for (const item of planned.label)
        await github(token, "POST", `${issue(item)}/labels`, {
            labels: [LABEL],
        });
    for (const item of planned.close) {
        await github(token, "POST", `${issue(item)}/comments`, {
            body: CLOSE_NOTE,
        });
        const kind = item.pull_request ? "pulls" : "issues";
        await github(token, "PATCH", `/repos/${repo}/${kind}/${item.number}`, {
            state: "closed",
        });
    }
    // Only the item just opened gets the note; an existing backlog waits
    // quietly instead of receiving one comment per item.
    if (planned.waiting.some((i) => i.number === opened?.number))
        await github(token, "POST", `${issue(opened)}/comments`, {
            body: WAIT_NOTE,
        });
    return planned;
}

// GitHub's own closing references (keywords and manual links), same repo only.
async function closingIssues(token, repo, numbers) {
    const [owner, name] = repo.split("/");
    const closes = new Map();
    for (let i = 0; i < numbers.length; i += 50) {
        const chunk = numbers.slice(i, i + 50);
        const fields = chunk.map(
            (n) =>
                `p${n}: pullRequest(number: ${n}) { closingIssuesReferences(first: 10) { nodes { number repository { nameWithOwner } } } }`,
        );
        const { data } = await github(token, "POST", "/graphql", {
            query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
            variables: { owner, name },
        });
        for (const n of chunk)
            closes.set(
                n,
                data.repository[`p${n}`].closingIssuesReferences.nodes
                    .filter((ref) => ref.repository.nameWithOwner === repo)
                    .map((ref) => ref.number),
            );
    }
    return closes;
}

if (import.meta.url === `file://${process.argv[1]}`) await run(process.env);
