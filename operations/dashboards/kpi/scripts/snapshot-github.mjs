// Daily public repository totals and Discord member counts; the Actions token
// never reaches the dashboard.
const repo = "pollinations/pollinations";
const branch = "kpi-data";
const path = "github-stars.json";
const submissionsPath = "github-app-submissions.json";
const submissionsSince = "2025-10-01";
const discordPath = "discord-members.json";
const discordInvite = "k9F7SyTgqn";
const token = process.env.GH_TOKEN;
if (!token) throw new Error("GH_TOKEN is required");

// A single stalled GitHub/Discord connection would otherwise hang the whole
// snapshot job until the workflow timeout — and a 3xx would repeat the
// Actions token to wherever the redirect lands.
const FETCH_TIMEOUT_MS = 15_000;

async function github(path, method = "GET", body) {
    const response = await fetch(
        `https://api.github.com/repos/${repo}/${path}`,
        {
            method,
            redirect: "manual",
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            body: body ? JSON.stringify(body) : undefined,
        },
    );
    if (response.status === 404 && method === "GET") return null;
    if (!response.ok)
        throw new Error(`GitHub ${method} ${path}: ${response.status}`);
    return response.json();
}

let ref = await github(`git/ref/heads/${branch}`);
if (!ref) {
    const main = await github("git/ref/heads/main");
    ref = await github("git/refs", "POST", {
        ref: `refs/heads/${branch}`,
        sha: main.object.sha,
    });
}
const capturedAt = new Date().toISOString();
const date = capturedAt.slice(0, 10);

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// Keep the first observation of the day, including on workflow retries.
async function appendDaily(path, label, counts) {
    const file = await github(`contents/${path}?ref=${branch}`);
    const snapshots = file
        ? JSON.parse(Buffer.from(file.content, "base64").toString("utf8"))
        : [];
    if (snapshots.some((snapshot) => snapshot.date === date)) return;
    snapshots.push({ date, ...counts, capturedAt });
    await github(`contents/${path}`, "PUT", {
        branch,
        sha: file?.sha,
        message: `chore: snapshot ${label} ${date}`,
        content: Buffer.from(
            `${JSON.stringify(snapshots, null, 2)}\n`,
        ).toString("base64"),
    });
    console.log(`Recorded ${label} on ${date}: ${JSON.stringify(counts)}`);
}

const response = await fetch(`https://api.github.com/repos/${repo}`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
});
if (!response.ok) throw new Error(`GitHub repository: ${response.status}`);
const { stargazers_count: stars } = await response.json();
if (!isCount(stars)) throw new Error("Invalid star count");
await appendDaily(path, "GitHub stars", { stars });

// Weekly APP-SUBMISSION issues, recounted each run because a label can be
// added after an issue opens. The file changes only when a count does.
const weekly = {};
for (let page = 1; ; page++) {
    const issues = await github(
        `issues?state=all&labels=APP-SUBMISSION&since=${submissionsSince}T00:00:00Z&per_page=100&page=${page}`,
    );
    for (const issue of issues) {
        if (issue.pull_request || issue.created_at < submissionsSince) continue;
        const monday = new Date(issue.created_at.slice(0, 10));
        monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
        const week = monday.toISOString().slice(0, 10);
        weekly[week] = (weekly[week] ?? 0) + 1;
    }
    if (issues.length < 100) break;
}
const submissions = Object.entries(weekly)
    .map(([week, submitted]) => ({ week, submitted }))
    .sort((a, b) => a.week.localeCompare(b.week));
const content = `${JSON.stringify(submissions, null, 2)}\n`;
const submissionsFile = await github(
    `contents/${submissionsPath}?ref=${branch}`,
);
const stored =
    submissionsFile &&
    Buffer.from(submissionsFile.content, "base64").toString("utf8");
if (stored !== content) {
    await github(`contents/${submissionsPath}`, "PUT", {
        branch,
        sha: submissionsFile?.sha,
        message: `chore: snapshot app submissions ${date}`,
        content: Buffer.from(content).toString("base64"),
    });
    console.log(`Recorded app submissions for ${submissions.length} weeks`);
}

// Public invite counts: no key needed. Online is whoever is online at capture.
const invite = await fetch(
    `https://discord.com/api/v10/invites/${discordInvite}?with_counts=true`,
    { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
);
if (!invite.ok) throw new Error(`Discord invite: ${invite.status}`);
const {
    approximate_member_count: members,
    approximate_presence_count: online,
} = await invite.json();
if (!isCount(members) || !isCount(online))
    throw new Error("Invalid Discord counts");
await appendDaily(discordPath, "Discord members", { members, online });
