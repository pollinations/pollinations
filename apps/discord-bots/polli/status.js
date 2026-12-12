// Read-only GitHub status for `/polli status`: issue/PR state, reviews and
// checks with no model call. Public repository data, so no token is required;
// GITHUB_TOKEN only raises the rate limit when the deploy already provides it.

const REPO = "pollinations/pollinations";
const API = `https://api.github.com/repos/${REPO}`;

async function github(path, fetchImpl) {
    const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": "pollinations-polli-status",
    };
    if (process.env.GITHUB_TOKEN)
        headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetchImpl(`${API}${path}`, {
        headers,
        signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return null;
    if (!response.ok)
        throw new Error(`GitHub answered HTTP ${response.status}`);
    return response.json();
}

export async function fetchStatus(number, fetchImpl = fetch) {
    const item = await github(`/issues/${number}`, fetchImpl);
    if (!item) return { item: null };
    if (!item.pull_request)
        return { item, pull: null, checks: null, reviews: null };

    const pull = await github(`/pulls/${number}`, fetchImpl);
    if (!pull) return { item, pull: null, checks: null, reviews: null };
    const [checks, reviews] = await Promise.all([
        github(`/commits/${pull.head.sha}/check-runs?per_page=100`, fetchImpl)
            .then((data) => data?.check_runs ?? [])
            .catch(() => null),
        github(`/pulls/${number}/reviews?per_page=100`, fetchImpl).catch(
            () => null,
        ),
    ]);
    return { item, pull, checks, reviews };
}

const FAILED = new Set([
    "failure",
    "timed_out",
    "cancelled",
    "action_required",
    "stale",
]);

function reviewSummary(reviews) {
    if (reviews === null) return "reviews unavailable";
    const latest = new Map();
    for (const review of reviews) {
        if (!review.user?.login || review.state === "COMMENTED") continue;
        if (review.state === "PENDING") continue;
        latest.set(review.user.login, review.state);
    }
    if (latest.size === 0) return "no reviews";
    const states = [...latest.entries()]
        .map(
            ([login, state]) =>
                `${state.split("_").join(" ").toLowerCase()} by @${login}`,
        )
        .sort();
    return states.join(", ");
}

function checkSummary(checks) {
    if (checks === null) return "checks unavailable";
    if (checks.length === 0) return "no checks reported";
    const failing = checks.filter((check) => FAILED.has(check.conclusion));
    const pending = checks.filter((check) => check.status !== "completed");
    const passed = checks.filter((check) => check.conclusion === "success");
    const parts = [`${passed.length} passed`];
    if (failing.length) {
        const names = failing
            .slice(0, 3)
            .map((check) => check.name)
            .join(", ");
        parts.push(
            `${failing.length} failing${failing.length ? `: ${names}` : ""}`,
        );
    }
    if (pending.length) parts.push(`${pending.length} pending`);
    return parts.join(", ");
}

function clip(text, max = 1900) {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function statusText({ item, pull, checks, reviews }) {
    if (!item)
        return "No issue or PR with that number in pollinations/pollinations.";
    const kind = pull ? "PR" : "Issue";
    const state = pull?.merged_at
        ? "Merged"
        : pull?.draft
          ? "Draft PR"
          : item.state === "open"
            ? "Open"
            : "Closed";
    const labels = (item.labels ?? [])
        .map((label) => `#${label.name}`)
        .slice(0, 6)
        .join(", ");
    const lines = [
        `**#${item.number} ${item.title}**`,
        `**${state} ${kind}** · @${item.user?.login ?? "ghost"}`,
        `Labels: ${labels || "none"}`,
    ];
    if (pull) {
        lines.push(`Checks: ${checkSummary(checks)}`);
        lines.push(`Reviews: ${reviewSummary(reviews)}`);
    }
    lines.push(`<${item.html_url}>`);
    return clip(lines.join("\n"));
}
