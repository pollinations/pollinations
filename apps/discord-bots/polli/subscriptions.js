// Issue subscriptions: storage, the five DM commands, the agent's tools and
// the notifier that polls GitHub and tells subscribers what changed.
// GitHub (`graphql`), the model (`ask`) and Discord (`discord`) are injected.

import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const OWNER = "pollinations";
const REPO = "pollinations";
const REPO_NAME = `${OWNER}/${REPO}`;
const DISCORD_UNKNOWN_CHANNEL = 10003;

// Discord snowflakes exceed 2^53, so ids go in as BigInt and come out as text.
const big = (id) => (id == null ? null : BigInt(id));
const ISSUE_FIELDS = `number title state url comments { totalCount } labels(first: 50) { nodes { name } }`;

const toIssue = (node) => ({
    number: node.number,
    title: node.title,
    state: String(node.state).toLowerCase(),
    url: node.url,
    commentsCount: node.comments?.totalCount ?? 0,
    labels: (node.labels?.nodes ?? []).map((label) => label.name),
});

// SQLite files hold who follows what: keep them owner-only (POSIX).
function protect(path) {
    if (process.platform === "win32") return;
    for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`])
        if (existsSync(file)) chmodSync(file, 0o600);
}

export function openSubscriptions(path) {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dir, 0o700);
    const db = new DatabaseSync(path);
    protect(path);
    db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA cache_size=10000;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS subscriptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            issue_number INTEGER NOT NULL,
            channel_id INTEGER NOT NULL,
            guild_id INTEGER,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            last_notified_at TEXT,
            last_state TEXT,
            last_comment_count INTEGER DEFAULT 0,
            last_labels TEXT,
            UNIQUE(user_id, issue_number)
        );
        CREATE INDEX IF NOT EXISTS idx_issue_number ON subscriptions(issue_number);
        CREATE INDEX IF NOT EXISTS idx_user_id ON subscriptions(user_id);
    `);
    protect(path);
    const q = (sql) => db.prepare(sql);
    const ids = "CAST(user_id AS TEXT) AS userId, CAST(channel_id AS TEXT) AS channelId, CAST(guild_id AS TEXT) AS guildId";
    const parse = (row) => ({ ...row, lastLabels: JSON.parse(row.lastLabels ?? "[]") });
    return {
        /** Returns true when stored (an existing subscription is replaced). */
        subscribe(userId, issueNumber, channelId, guildId = null, initial = {}) {
            q(
                `INSERT OR REPLACE INTO subscriptions
                 (user_id, issue_number, channel_id, guild_id, last_state, last_comment_count, last_labels)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ).run(
                big(userId),
                issueNumber,
                big(channelId),
                big(guildId),
                initial.state ?? "open",
                initial.commentsCount ?? 0,
                JSON.stringify(initial.labels ?? []),
            );
            protect(path);
            return true;
        },
        unsubscribe: (userId, issueNumber) =>
            q("DELETE FROM subscriptions WHERE user_id = ? AND issue_number = ?").run(big(userId), issueNumber).changes > 0,
        /** Returns the number of subscriptions removed. */
        unsubscribeAll: (userId) =>
            Number(q("DELETE FROM subscriptions WHERE user_id = ?").run(big(userId)).changes),
        forUser: (userId) =>
            q(
                `SELECT issue_number AS issueNumber, ${ids}, created_at AS createdAt, last_state AS lastState
                 FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
            ).all(big(userId)),
        issues: () => q("SELECT DISTINCT issue_number AS n FROM subscriptions").all().map((row) => row.n),
        forIssue: (issueNumber) =>
            q(
                `SELECT issue_number AS issueNumber, ${ids}, last_state AS lastState,
                        last_comment_count AS lastCommentCount, last_labels AS lastLabels
                 FROM subscriptions WHERE issue_number = ?`,
            ).all(issueNumber).map(parse),
        updateState(issueNumber, state, commentCount, labels) {
            q(
                `UPDATE subscriptions SET last_state = ?, last_comment_count = ?, last_labels = ?, last_notified_at = ?
                 WHERE issue_number = ?`,
            ).run(state, commentCount, JSON.stringify(labels), new Date().toISOString(), issueNumber);
            protect(path);
        },
        isSubscribed: (userId, issueNumber) =>
            q("SELECT 1 AS x FROM subscriptions WHERE user_id = ? AND issue_number = ?").get(big(userId), issueNumber) !== undefined,
        count: () => Number(q("SELECT COUNT(*) AS n FROM subscriptions").get().n),
        pragma: (name) => db.prepare(`PRAGMA ${name}`).get(),
        close: () => db.close(),
    };
}

/** One issue with its newest comments, or null when it does not exist. */
async function fetchIssue(graphql, number, comments = 0) {
    const commentField = comments
        ? `comments(last: ${comments}) { totalCount nodes { author { login } body } }`
        : "";
    let data;
    try {
        data = await graphql(
            `query($owner: String!, $repo: String!, $number: Int!) {
                repository(owner: $owner, name: $repo) { issue(number: $number) { ${ISSUE_FIELDS} ${commentField} } }
            }`,
            { owner: OWNER, repo: REPO, number },
        );
    } catch (err) {
        if (/Could not resolve to an Issue/i.test(String(err?.message))) return null;
        throw err;
    }
    const node = data?.repository?.issue;
    if (!node) return null;
    return {
        ...toIssue(node),
        comments: (node.comments?.nodes ?? []).map((c) => ({ author: c.author?.login ?? "someone", body: c.body ?? "" })),
    };
}

// ---- shared actions (tools and DM commands) ---------------------------------

const actions = ({ store, graphql }) => ({
    async subscribe(issueNumber, userId, channelId, guildId = null) {
        // Stored numbers are spliced into the notifier's batch query.
        if (!(Number.isSafeInteger(issueNumber) && issueNumber > 0))
            return { success: false, message: "Issue number must be a positive integer." };
        let issue;
        try {
            issue = await fetchIssue(graphql, issueNumber);
        } catch {
            return { success: false, message: `❌ Failed to subscribe to #${issueNumber}. Please try again.` };
        }
        if (!issue) return { success: false, message: `Issue #${issueNumber} does not exist.` };
        store.subscribe(userId, issueNumber, channelId, guildId, issue);
        return {
            success: true,
            message: `✅ Subscribed to **#${issueNumber}**: ${issue.title || "Unknown"}\n\nYou'll get DM notifications when there are updates!`,
        };
    },
    unsubscribe(issueNumber, userId) {
        return store.unsubscribe(userId, issueNumber)
            ? { success: true, message: `✅ Unsubscribed from **#${issueNumber}**` }
            : { success: false, message: `You weren't subscribed to #${issueNumber}` };
    },
    unsubscribeAll(userId) {
        const count = store.unsubscribeAll(userId);
        return count > 0
            ? { success: true, message: `✅ Unsubscribed from **${count}** issue(s)` }
            : { success: true, message: "You didn't have any active subscriptions" };
    },
    list(userId) {
        const subs = store.forUser(userId);
        if (!subs.length)
            return {
                success: true,
                message: "📭 You don't have any active subscriptions.\n\nUse `subscribe #123` to subscribe to an issue!",
            };
        const lines = ["📬 **Your Subscriptions:**\n"];
        for (const sub of subs) {
            const state = sub.lastState ?? "open";
            lines.push(`${state === "open" ? "🟢" : "🔴"} **#${sub.issueNumber}** (${state})`);
        }
        lines.push(`\n*${subs.length} subscription(s) total*`);
        return { success: true, message: lines.join("\n") };
    },
});

const issueArg = {
    type: "object",
    properties: { issue_number: { type: "integer", description: "GitHub issue number" } },
    required: ["issue_number"],
};

/** The subscribe/unsubscribe/unsubscribe_all/list tools; identity comes from ctx. */
export function subscriptionTools({ store, graphql }) {
    const act = actions({ store, graphql });
    const none = { type: "object", properties: {} };
    return [
        {
            name: "subscribe_issue",
            description: "Subscribe the user to notifications (DM) about updates to a GitHub issue.",
            parameters: issueArg,
            run: (a, ctx) => act.subscribe(a.issue_number, ctx.userId, ctx.channelId, ctx.guildId ?? null),
        },
        {
            name: "unsubscribe_issue",
            description: "Unsubscribe the user from notifications about a GitHub issue.",
            parameters: issueArg,
            run: async (a, ctx) => act.unsubscribe(a.issue_number, ctx.userId),
        },
        {
            name: "unsubscribe_all",
            description: "Unsubscribe the user from all issue notifications.",
            parameters: none,
            run: async (_a, ctx) => act.unsubscribeAll(ctx.userId),
        },
        {
            name: "list_subscriptions",
            description: "List the user's active issue subscriptions.",
            parameters: none,
            run: async (_a, ctx) => act.list(ctx.userId),
        },
    ];
}

// ---- DM commands ------------------------------------------------------------

const PRIVACY = [
    "**Privacy and data requests**",
    "Privacy policy: https://pollinations.ai/privacy",
    "For deletion or correction of your data, email hello@pollinations.ai with your Discord user ID and the relevant message or issue links. Do not send passwords or API keys.",
    "To remove all issue-notification subscriptions now, DM `unsubscribe all`. That command removes subscriptions only; it does not erase Discord messages, GitHub content, operational logs or provider-held data.",
].join("\n");

const HELP = [
    "**DM Commands:**",
    "• `subscribe #123` - Subscribe to issue updates",
    "• `unsubscribe #123` - Unsubscribe from an issue",
    "• `unsubscribe all` - Unsubscribe from all issues",
    "• `list subscriptions` - See your subscriptions",
    "• `privacy` - Privacy policy and deletion/correction contact",
    "",
    "For other requests, please @mention me in a server channel!",
].join("\n");

/** Reply text for a DM; DMs have no guild, so subscriptions store none. */
export async function handleDm(text, userId, channelId, { store, graphql }) {
    const t = text.trim().toLowerCase();
    if (["privacy", "privacy policy", "delete data", "delete my data"].includes(t)) return PRIVACY;
    const act = actions({ store, graphql });

    const sub = t.match(/subscribe\s+(?:to\s+)?#?(\d+)/);
    if (sub && !t.includes("unsubscribe"))
        return (await act.subscribe(Number(sub[1]), userId, channelId, null)).message;
    if (t.includes("unsubscribe") && t.includes("all")) return act.unsubscribeAll(userId).message;
    const unsub = t.match(/unsubscribe\s+(?:from\s+)?#?(\d+)/);
    if (unsub) return act.unsubscribe(Number(unsub[1]), userId).message;
    if (t.includes("subscriptions") || t.includes("list") || t.includes("my sub")) return act.list(userId).message;
    return HELP;
}

// ---- notifier ---------------------------------------------------------------

async function fetchBatch(graphql, numbers) {
    const fields = numbers.map((n) => `i${n}: issue(number: ${n}) { ${ISSUE_FIELDS} }`).join("\n");
    const data = await graphql(
        `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`,
        { owner: OWNER, repo: REPO },
    );
    return Object.values(data?.repository ?? {}).filter(Boolean).map(toIssue);
}

function diff(sub, issue, newComments) {
    const changes = [];
    if (sub.lastState !== issue.state)
        changes.push({ type: issue.state === "closed" ? "closed" : "reopened", data: {} });
    if (issue.commentsCount > sub.lastCommentCount) {
        const fresh = issue.commentsCount - sub.lastCommentCount;
        const recent = newComments.slice(-fresh);
        for (const c of recent) changes.push({ type: "comment", data: c });
        if (!recent.length)
            changes.push({
                type: "comment",
                data: { author: "unknown", body: `(${fresh} new comment${fresh > 1 ? "s" : ""})` },
            });
    }
    const added = issue.labels.filter((l) => !sub.lastLabels.includes(l));
    const removed = sub.lastLabels.filter((l) => !issue.labels.includes(l));
    if (added.length) changes.push({ type: "labels_added", data: { labels: added } });
    if (removed.length) changes.push({ type: "labels_removed", data: { labels: removed } });
    return changes;
}

const plain = (issue, changes) =>
    `Update on #${issue.number} ${issue.title}:\n${changes
        .map((c) => `• ${c.type}${c.data.author ? ` (${c.data.author})` : ""}${c.data.labels ? `: ${c.data.labels.join(", ")}` : ""}`)
        .join("\n")}\n${issue.url}`;

async function notify({ store, ask, discord }, sub, issue, changes) {
    const url = issue.url || `https://github.com/${REPO_NAME}/issues/${issue.number}`;
    let message;
    try {
        message = await ask(
            `Write a short, friendly Discord notification about updates to GitHub issue #${issue.number} "${issue.title}" (${url}). ` +
                `Summarize comment bodies briefly; do not invent details. Changes as JSON:\n${JSON.stringify(changes)}`,
        );
    } catch {
        message = "";
    }
    message = message?.trim() || plain(issue, changes);
    try {
        await discord.sendDm(sub.userId, message);
        return;
    } catch {
        // DMs closed or failed: fall back to the channel it was subscribed in.
    }
    try {
        await discord.sendChannel(sub.channelId, `<@${sub.userId}> ${message}`, sub.userId);
    } catch (err) {
        if (err?.code === DISCORD_UNKNOWN_CHANNEL || err?.status === 404)
            store.unsubscribe(sub.userId, issue.number);
    }
}

async function checkIssue(deps, issue) {
    const subs = deps.store.forIssue(issue.number);
    if (!subs.length) return;
    const behind = Math.max(0, ...subs.map((s) => issue.commentsCount - s.lastCommentCount));
    let comments = [];
    if (behind > 0)
        comments = (await fetchIssue(deps.graphql, issue.number, Math.min(behind + 1, 5)))?.comments ?? [];
    for (const sub of subs) {
        const changes = diff(sub, issue, comments);
        if (changes.length) await notify(deps, sub, issue, changes);
    }
    deps.store.updateState(issue.number, issue.state, issue.commentsCount, issue.labels);
}

/** One poll. Returns true when it ended normally (false: back off). */
export async function pollOnce(deps) {
    const { store, graphql } = deps;
    const numbers = store.issues();
    if (!numbers.length) return false;
    let issues;
    try {
        issues = await fetchBatch(graphql, numbers);
    } catch (err) {
        // One deleted issue fails the whole batch: probe each to drop its subscriptions.
        if (/Could not resolve to an Issue/i.test(String(err?.message)))
            for (const n of numbers)
                try {
                    await fetchBatch(graphql, [n]);
                } catch {
                    store.forIssue(n).forEach((s) => store.unsubscribe(s.userId, n));
                }
        return false;
    }
    for (const issue of issues) await checkIssue(deps, issue);
    return true;
}

/** Polls every `intervalMs` (half that after an empty or failed poll); returns stop(). */
export function startNotifier({ intervalMs = 120000, ...deps }) {
    let timer;
    let stopped = false;
    const loop = async () => {
        let ok = false;
        try {
            ok = await pollOnce(deps);
        } catch {
            // back off and retry on the next tick
        }
        if (!stopped) timer = setTimeout(loop, ok ? intervalMs : intervalMs / 2);
    };
    loop();
    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}
