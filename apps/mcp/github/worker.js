import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { readResponseText } from "../../../shared/response-bytes.ts";

// Read-only GitHub access for hosted agents. Secrets: GITHUB_APP_ID,
// GITHUB_INSTALLATION_ID, GITHUB_PRIVATE_KEY (App key, PKCS#1 or PKCS#8 PEM)
// mint, on demand, an installation token limited to this repository with read
// permissions, so GitHub itself refuses writes and other repositories. It is
// cached per isolate and renewed five minutes before its hour is up; a PAT is
// never used for ordinary reads. GITHUB_PROJECT_PAT (optional) serves only
// Projects V2 reads, which the repository-scoped token cannot reach.
const OWNER = "pollinations";
const NAME = "pollinations";
const REPO = `${OWNER}/${NAME}`;
const API = "https://api.github.com";
const MAX_BYTES = 5 * 1024 * 1024;
const TOO_LARGE = "GitHub response is too large";
const TOKEN_RENEW_MS = 5 * 60_000;
const TOKEN_LIFETIME_MS = 60 * 60_000;
const CACHE_TTL_MS = 300_000;
const CACHE_MAX = 512;
const READ_PERMISSIONS = {
    contents: "read",
    issues: "read",
    pull_requests: "read",
    metadata: "read",
};
const PROJECT_ACCESS_ERROR =
    "ProjectV2 access requires GitHub App with project permissions OR GITHUB_PROJECT_PAT";

const GITHUB_LOGIN_RE =
    /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const QUALIFIER_RE =
    /(?:^|(?<=[\s(]))(repo|org|user|owner|is|state|author|base|label|milestone):("[^"]*"|[^\s()]+)/gi;
const PR_INTENT_RE = /\bprs?\b|\bpull requests?\b|\bmerge(?:d)?\b/i;
const ISSUE_INTENT_RE =
    /\bissues?\b|\bspam\b|\bstale\b|\bbugs?\b|\breports?\b/i;

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
const day = (s) => (s ? s.slice(0, 10) : "");
const login = (user, fallback = "ghost") => user?.login ?? fallback;
const names = (connection) => (connection?.nodes ?? []).map((n) => n.name);
const quote = (s) => s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

// Keep native GitHub search syntax while pinning repository and item kind.
export function buildScopedSearchQuery(
    nativeQuery,
    { repository, kind, state, author, base },
) {
    const found = {};
    for (const [, key, value] of nativeQuery.matchAll(QUALIFIER_RE)) {
        const name = key.toLowerCase();
        found[name] ??= [];
        found[name].push(value.replace(/^"+|"+$/g, "").toLowerCase());
    }
    // org:/user:/owner: widen the search beyond the pinned repository.
    if (
        found.org ||
        found.user ||
        found.owner ||
        (found.repo ?? []).some((v) => v !== repository.toLowerCase())
    ) {
        return {
            error: "query repo qualifier conflicts with the configured repository",
        };
    }
    const kinds = new Set(found.is ?? []);
    const conflicting = kind === "pr" ? ["issue"] : ["pr", "pull-request"];
    if (conflicting.some((k) => kinds.has(k))) {
        return { error: `query must target ${kind}s, not the other item kind` };
    }
    const wanted = state?.toLowerCase();
    const stateValues = ["open", "closed", "merged"].filter(
        (v) => kinds.has(v) || (found.state ?? []).includes(v),
    );
    if (
        wanted &&
        wanted !== "all" &&
        stateValues.length &&
        !stateValues.includes(wanted)
    ) {
        return { error: "query state qualifier conflicts with state filter" };
    }
    if (author && found.author) {
        return { error: "query author qualifier conflicts with author filter" };
    }
    if (base && found.base) {
        return { error: "query base qualifier conflicts with base filter" };
    }
    const native = nativeQuery.trim();
    return [
        `repo:${repository}`,
        `is:${kind}`,
        native && `(${native})`,
        wanted && wanted !== "all" && !stateValues.length && `is:${wanted}`,
        author && `author:${author}`,
        base && `base:"${quote(base)}"`,
    ]
        .filter(Boolean)
        .join(" ");
}

// Mutations and subscriptions never run, whatever the token allows.
export function hasGraphqlWrite(query) {
    const stripped = query
        .replace(/"""[\s\S]*?"""/g, " ")
        .replace(/"(?:[^"\\\n]|\\.)*"/g, " ")
        .replace(/#[^\n]*/g, " ");
    return /\b(mutation|subscription)\b/i.test(stripped);
}

const b64url = (bytes) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
const textBytes = (text) => new TextEncoder().encode(text);

const derLength = (n) =>
    n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
const der = (tag, bytes) => [tag, ...derLength(bytes.length), ...bytes];
const RSA_OID = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

// WebCrypto imports PKCS#8 only; GitHub issues PKCS#1 ("BEGIN RSA PRIVATE KEY").
async function importAppKey(pem) {
    const text = pem.replaceAll("\\n", "\n");
    const body = Uint8Array.from(
        atob(text.replace(/-----[^-]+-----|\s/g, "")),
        (c) => c.charCodeAt(0),
    );
    const pkcs8 = text.includes("BEGIN RSA PRIVATE KEY")
        ? new Uint8Array(
              der(0x30, [
                  0x02,
                  0x01,
                  0x00,
                  ...der(0x30, [...der(0x06, RSA_OID), 0x05, 0x00]),
                  ...der(0x04, [...body]),
              ]),
          )
        : body;
    return crypto.subtle.importKey(
        "pkcs8",
        pkcs8,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"],
    );
}

async function appJwt(env, now) {
    const seconds = Math.floor(now() / 1000);
    const header = b64url(
        textBytes(JSON.stringify({ alg: "RS256", typ: "JWT" })),
    );
    const claims = b64url(
        textBytes(
            JSON.stringify({
                iat: seconds - 30,
                exp: seconds + 60,
                iss: env.GITHUB_APP_ID,
            }),
        ),
    );
    const key = await importAppKey(env.GITHUB_PRIVATE_KEY);
    const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        textBytes(`${header}.${claims}`),
    );
    return `${header}.${claims}.${b64url(signature)}`;
}

// Per-isolate state, created once per worker: the minted token and a small
// TTL cache for labels and milestones.
function newState() {
    return { token: null, cache: new Map() };
}

async function cached(state, now, key, load) {
    const hit = state.cache.get(key);
    if (hit && now() < hit.expiresAt) return hit.value;
    const value = await load();
    if (!value.error) {
        state.cache.delete(key);
        if (state.cache.size >= CACHE_MAX) {
            state.cache.delete(state.cache.keys().next().value);
        }
        state.cache.set(key, { value, expiresAt: now() + CACHE_TTL_MS });
    }
    return value;
}

function makeClient(env, fetchImpl, state, now) {
    // Installation token limited to this repository with read permissions.
    // Concurrent callers share one in-flight mint.
    async function readToken() {
        const hit = state.token;
        if (hit && now() < hit.expiresAt - TOKEN_RENEW_MS) return hit.promise;
        const entry = {
            expiresAt: now() + TOKEN_LIFETIME_MS,
            promise: mint().catch((error) => {
                if (state.token === entry) state.token = null;
                throw error;
            }),
        };
        state.token = entry;
        return entry.promise;
    }

    async function mint() {
        const response = await fetchImpl(
            `${API}/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${await appJwt(env, now)}`,
                    Accept: "application/vnd.github+json",
                    "X-GitHub-Api-Version": "2022-11-28",
                    "Content-Type": "application/json",
                    "User-Agent": "pollinations-github-mcp",
                },
                body: JSON.stringify({
                    repositories: [NAME],
                    permissions: READ_PERMISSIONS,
                }),
                signal: AbortSignal.timeout(15_000),
            },
        );
        const raw = await read(response);
        if (response.status !== 201) {
            throw new Error(`token request failed ${response.status}`);
        }
        return JSON.parse(raw).token;
    }

    // Bearer for a call: the project PAT for Projects V2 when set, else the
    // app token. null = not configured, undefined = minting failed.
    async function bearer(projects) {
        if (projects && env.GITHUB_PROJECT_PAT) return env.GITHUB_PROJECT_PAT;
        if (
            !(
                env.GITHUB_APP_ID &&
                env.GITHUB_INSTALLATION_ID &&
                env.GITHUB_PRIVATE_KEY
            )
        ) {
            return null;
        }
        try {
            return await readToken();
        } catch {
            return undefined;
        }
    }

    const noToken = (token) => ({
        error:
            token === null
                ? "GitHub token not configured"
                : "GitHub token unavailable",
    });

    const baseHeaders = (token) => ({
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "pollinations-github-mcp",
    });

    async function read(response) {
        try {
            return await readResponseText(
                response,
                MAX_BYTES,
                () => new Error(TOO_LARGE),
            );
        } finally {
            await response.body?.cancel().catch(() => {});
        }
    }

    // { data } | { error, data?, partial? }
    async function gql(query, variables, { projects = false } = {}) {
        const token = await bearer(projects);
        if (!token) return noToken(token);
        const headers = {
            ...baseHeaders(token),
            "Content-Type": "application/json",
        };
        if (query.includes("subIssue") || query.includes("parent")) {
            headers["GraphQL-Features"] = "sub_issues";
        }
        try {
            const response = await fetchImpl(`${API}/graphql`, {
                method: "POST",
                headers,
                body: JSON.stringify(
                    variables ? { query, variables } : { query },
                ),
                signal: AbortSignal.timeout(15_000),
            });
            const raw = await read(response);
            if (response.status !== 200) {
                return { error: `GitHub API error ${response.status}` };
            }
            const body = JSON.parse(raw);
            if (body.errors) {
                return {
                    data: body.data ?? null,
                    error: body.errors
                        .map((e) => e.message ?? "GraphQL error")
                        .join("; "),
                    partial: body.data != null,
                };
            }
            return { data: body.data ?? null };
        } catch (error) {
            return {
                error:
                    error?.message === TOO_LARGE
                        ? TOO_LARGE
                        : "GitHub request failed",
            };
        }
    }

    // GET only. { status, text } | { error }
    async function get(url, accept = "application/vnd.github+json") {
        const token = await bearer(false);
        if (!token) return noToken(token);
        try {
            const response = await fetchImpl(url, {
                method: "GET",
                headers: { ...baseHeaders(token), Accept: accept },
                signal: AbortSignal.timeout(30_000),
            });
            return { status: response.status, text: await read(response) };
        } catch (error) {
            return {
                error:
                    error?.message === TOO_LARGE
                        ? TOO_LARGE
                        : "GitHub request failed",
            };
        }
    }

    return { gql, get, cached: (key, load) => cached(state, now, key, load) };
}

const notFound = (what) => ({ error: `${what} not found`, not_found: true });
const httpFailure = (status, what) =>
    status === 404 ? notFound(what) : { error: `GitHub API error: ${status}` };

// ---------------------------------------------------------------- issues

const formatIssueList = (issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state.toLowerCase(),
    url: issue.url,
    created_at: day(issue.createdAt),
    author: login(issue.author),
    labels: names(issue.labels),
    comments_count: issue.comments?.totalCount ?? 0,
});

const formatComment = (c) => ({
    author: login(c.author),
    body: c.body,
    created_at: day(c.createdAt),
});

function formatIssueFull(issue) {
    const result = {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        state: issue.state.toLowerCase(),
        url: issue.url,
        created_at: day(issue.createdAt),
        updated_at: day(issue.updatedAt),
        author: login(issue.author),
        labels: names(issue.labels),
        assignees: (issue.assignees?.nodes ?? []).map((a) => a.login),
        comments_count: issue.comments?.totalCount ?? 0,
    };
    if (issue.comments?.nodes) {
        result.comments = issue.comments.nodes.map(formatComment);
    }
    if (issue.subIssues?.totalCount > 0) {
        result.sub_issues = issue.subIssues.nodes.map((s) => ({
            number: s.number,
            title: s.title,
            state: s.state.toLowerCase(),
            url: s.url,
        }));
        result.sub_issues_count = issue.subIssues.totalCount;
    }
    if (issue.subIssuesSummary) {
        result.sub_issues_summary = {
            total: issue.subIssuesSummary.total ?? 0,
            completed: issue.subIssuesSummary.completed ?? 0,
            percent_completed: issue.subIssuesSummary.percentCompleted ?? 0,
        };
    }
    if (issue.parent) {
        result.parent_issue = {
            number: issue.parent.number,
            title: issue.parent.title,
            state: issue.parent.state.toLowerCase(),
            url: issue.parent.url,
        };
    }
    return result;
}

async function getIssueFull(gh, number, commentsCount = 5) {
    const result = await gh.gql(
        `query GetIssueFull($owner: String!, $repo: String!, $number: Int!, $commentsCount: Int!) {
            repository(owner: $owner, name: $repo) {
                issue(number: $number) {
                    number title body state url createdAt updatedAt
                    author { login }
                    labels(first: 10) { nodes { name } }
                    assignees(first: 5) { nodes { login } }
                    comments(last: $commentsCount) {
                        totalCount
                        nodes { author { login } body createdAt }
                    }
                    subIssues(first: 50) { totalCount nodes { number title state url } }
                    subIssuesSummary { total completed percentCompleted }
                    parent { number title state url }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, number, commentsCount },
    );
    if (result.error) return { error: result.error };
    const issue = result.data?.repository?.issue;
    if (!issue) return notFound(`Issue #${number}`);
    return { issue: formatIssueFull(issue) };
}

async function searchIssuesFull(gh, { keywords, state, limit, query, cursor }) {
    if (query !== undefined && !query.trim()) {
        return { error: "query must not be blank" };
    }
    if (cursor && query === undefined) {
        return { error: "cursor requires query search mode" };
    }
    let search;
    if (query !== undefined) {
        search = buildScopedSearchQuery(query, {
            repository: REPO,
            kind: "issue",
            state,
        });
        if (typeof search !== "string") return search;
    } else {
        const filter =
            state === "open" || state === "closed" ? `is:${state}` : "";
        search = `repo:${REPO} is:issue ${filter} ${keywords}`;
    }
    const result = await gh.gql(
        `query SearchIssuesFull($query: String!, $limit: Int!, $after: String) {
            search(query: $query, type: ISSUE, first: $limit, after: $after) {
                issueCount
                pageInfo { hasNextPage endCursor }
                nodes {
                    ... on Issue {
                        number title body state url createdAt updatedAt
                        author { login }
                        labels(first: 5) { nodes { name } }
                        comments { totalCount }
                    }
                }
            }
        }`,
        { query: search, limit: clamp(limit, 1, 100), after: cursor ?? null },
    );
    if (result.error) {
        return { error: result.error, partial: result.partial ?? false };
    }
    const connection = result.data?.search;
    if (!connection) {
        return {
            items: [],
            count: 0,
            matched_total: 0,
            truncated: false,
            next_cursor: null,
        };
    }
    const items = (connection.nodes ?? []).filter(Boolean).map(formatIssueList);
    const more = Boolean(connection.pageInfo?.hasNextPage);
    return {
        items,
        count: items.length,
        matched_total: connection.issueCount ?? 0,
        truncated: more,
        next_cursor: more ? connection.pageInfo.endCursor : null,
    };
}

async function findSimilarIssues(gh, keywords, limit) {
    const result = await gh.gql(
        `query FindSimilar($query: String!, $limit: Int!) {
            search(query: $query, type: ISSUE, first: $limit) {
                nodes {
                    ... on Issue {
                        number title body state url createdAt
                        author { login }
                        labels(first: 3) { nodes { name } }
                        comments { totalCount }
                    }
                }
            }
        }`,
        {
            query: `repo:${REPO} is:issue is:open ${keywords}`,
            limit: clamp(limit, 1, 100),
        },
    );
    if (result.error) return { error: result.error };
    return (result.data?.search?.nodes ?? [])
        .filter(Boolean)
        .map(formatIssueList);
}

// Names on an issue's Author line: `ada`, or `ada`, `bea` for several.
export function authorNames(line) {
    const match = line.trim().match(/^\*\*Authors?:\*\*\s*(.*)$/);
    if (!match) return [];
    return match[1]
        .replace(/\s*\(UID:[^)]*\)\s*$/, "")
        .split(",")
        .map((name) => name.trim().replace(/^`|`$/g, "").toLowerCase());
}

// Issues whose submitted "**Author:**" line names the user.
async function searchUserIssues(gh, username, state, limit) {
    const wanted = clamp(limit, 1, 100);
    const filter = state === "open" || state === "closed" ? `is:${state}` : "";
    const search = `repo:${REPO} is:issue ${filter} "**Author:**" "${quote(username)}"`;
    const wantedName = username.toLowerCase();
    const matches = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
        const result = await gh.gql(
            `query SearchUserIssues($query: String!, $limit: Int!, $after: String) {
                search(query: $query, type: ISSUE, first: $limit, after: $after) {
                    pageInfo { hasNextPage endCursor }
                    nodes {
                        ... on Issue {
                            number title body state url createdAt author { login }
                            labels(first: 5) { nodes { name } }
                            comments { totalCount }
                        }
                    }
                }
            }`,
            { query: search, limit: 100, after: cursor },
        );
        if (result.error) return { error: result.error };
        const connection = result.data?.search ?? {};
        for (const node of connection.nodes ?? []) {
            if (!node) continue;
            const issue = formatIssueList(node);
            if (
                issue.body
                    .split(/\r?\n/)
                    .some((l) => authorNames(l).includes(wantedName))
            ) {
                matches.push(issue);
                if (matches.length >= wanted) return matches;
            }
        }
        cursor = connection.pageInfo?.endCursor;
        if (!connection.pageInfo?.hasNextPage || !cursor) break;
    }
    return matches;
}

async function getEditHistory(gh, number, isPr, limit, editIndex) {
    const type = isPr ? "pullRequest" : "issue";
    const label = isPr ? "PR" : "Issue";
    if (editIndex !== undefined && editIndex < 0) {
        return { error: "edit_index must be zero or greater" };
    }
    const result = await gh.gql(
        `query GetEditHistory($owner: String!, $repo: String!, $number: Int!, $limit: Int!) {
            repository(owner: $owner, name: $repo) {
                ${type}(number: $number) {
                    number title createdAt
                    author { login }
                    userContentEdits(first: $limit) {
                        totalCount
                        nodes { editedAt editor { login } diff }
                    }
                    timelineItems(first: 50, itemTypes: [RENAMED_TITLE_EVENT]) {
                        nodes {
                            ... on RenamedTitleEvent {
                                createdAt actor { login } previousTitle currentTitle
                            }
                        }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, number, limit: Math.min(limit, 100) },
    );
    if (result.error) return { error: result.error };
    const data = result.data?.repository?.[type];
    if (!data) return { error: `${label} #${number} not found` };

    const titleChanges = (data.timelineItems?.nodes ?? [])
        .filter(Boolean)
        .map((e) => ({
            date: e.createdAt.slice(0, 16).replace("T", " "),
            by: login(e.actor),
            from: e.previousTitle,
            to: e.currentTitle,
        }));
    const edits = data.userContentEdits?.nodes ?? [];
    if (editIndex !== undefined && editIndex >= edits.length) {
        return {
            error: `edit_index ${editIndex} is outside the ${edits.length} fetched edit(s)`,
        };
    }
    const bodyEdits = [];
    edits.forEach((edit, i) => {
        if (!edit) return;
        const diff = edit.diff ?? "(no diff available)";
        const full = editIndex === i;
        bodyEdits.push({
            index: i,
            date: edit.editedAt.slice(0, 16).replace("T", " "),
            by: login(edit.editor),
            diff:
                full || diff.length <= 500 ? diff : `${diff.slice(0, 500)}...`,
            truncated: !full && diff.length > 500,
        });
    });
    return {
        number: data.number,
        current_title: data.title,
        type: label,
        author: login(data.author),
        created: day(data.createdAt),
        title_changes: titleChanges,
        title_change_count: titleChanges.length,
        body_edits: bodyEdits,
        body_edit_count: data.userContentEdits?.totalCount ?? 0,
        has_edits: titleChanges.length > 0 || bodyEdits.length > 0,
    };
}

async function fetchLabels(gh, limit = 50, after) {
    return gh.cached(`labels:${limit}:${after}`, () =>
        loadLabels(gh, limit, after),
    );
}

async function loadLabels(gh, limit, after) {
    const result = await gh.gql(
        `query Labels($owner: String!, $repo: String!, $limit: Int!, $after: String) {
            repository(owner: $owner, name: $repo) {
                labels(first: $limit, after: $after) {
                    pageInfo { hasNextPage endCursor }
                    nodes { name color issues(states: OPEN) { totalCount } }
                }
            }
        }`,
        {
            owner: OWNER,
            repo: NAME,
            limit: clamp(limit, 1, 100),
            after: after ?? null,
        },
    );
    if (result.error) return { error: result.error };
    const connection = result.data?.repository?.labels ?? {};
    const labels = [...(connection.nodes ?? [])]
        .sort((a, b) => b.issues.totalCount - a.issues.totalCount)
        .map((l) => ({
            name: l.name,
            color: l.color,
            open_issues: l.issues.totalCount,
        }));
    return {
        labels,
        count: labels.length,
        truncated: Boolean(connection.pageInfo?.hasNextPage),
        next_cursor: connection.pageInfo?.endCursor ?? null,
    };
}

async function fetchMilestones(gh, state = "open", limit = 100, after) {
    return gh.cached(`milestones:${state}:${limit}:${after}`, () =>
        loadMilestones(gh, state, limit, after),
    );
}

async function loadMilestones(gh, state, limit, after) {
    const upper = state.toUpperCase();
    const result = await gh.gql(
        `query Milestones($owner: String!, $repo: String!, $states: [MilestoneState!], $limit: Int!, $after: String) {
            repository(owner: $owner, name: $repo) {
                milestones(first: $limit, after: $after, states: $states, orderBy: {field: DUE_DATE, direction: ASC}) {
                    pageInfo { hasNextPage endCursor }
                    nodes {
                        title description state number dueOn progressPercentage
                        issues(states: OPEN) { totalCount }
                        closedIssues: issues(states: CLOSED) { totalCount }
                    }
                }
            }
        }`,
        {
            owner: OWNER,
            repo: NAME,
            states: upper === "ALL" ? ["OPEN", "CLOSED"] : [upper],
            limit: clamp(limit, 1, 100),
            after: after ?? null,
        },
    );
    if (result.error) return { error: result.error };
    const connection = result.data?.repository?.milestones ?? {};
    const milestones = (connection.nodes ?? []).map((m) => ({
        title: m.title,
        description: m.description || "",
        state: m.state.toLowerCase(),
        number: m.number,
        open_issues: m.issues.totalCount,
        closed_issues: m.closedIssues.totalCount,
        progress: m.progressPercentage ?? 0,
        due_on: m.dueOn ? day(m.dueOn) : null,
    }));
    const more = Boolean(connection.pageInfo?.hasNextPage);
    return {
        milestones,
        count: milestones.length,
        truncated: more,
        next_cursor: more ? connection.pageInfo.endCursor : null,
    };
}

// ------------------------------------------------------------------- PRs

async function getPr(gh, number) {
    const result = await gh.gql(
        `query($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
                pullRequest(number: $number) {
                    id number title body state isDraft mergeable url createdAt updatedAt
                    additions deletions changedFiles headRefName headRefOid baseRefName
                    author { login }
                    labels(first: 20) { nodes { name } }
                    assignees(first: 10) { nodes { login } }
                    reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { name } } } }
                    reviews(first: 20) { nodes { id state body author { login } submittedAt } }
                    commits(last: 1) {
                        nodes {
                            commit {
                                oid
                                statusCheckRollup {
                                    state
                                    contexts(first: 30) {
                                        nodes {
                                            ... on CheckRun { name status conclusion }
                                            ... on StatusContext { context state }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, number },
    );
    if (result.error) return { error: result.error };
    const pr = result.data?.repository?.pullRequest;
    if (!pr) return notFound(`PR #${number}`);
    const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? {};
    return {
        number: pr.number,
        title: pr.title,
        body: pr.body ?? "",
        state: pr.state.toLowerCase(),
        draft: pr.isDraft,
        mergeable: pr.mergeable,
        url: pr.url,
        head: { ref: pr.headRefName, sha: pr.headRefOid.slice(0, 7) },
        base: { ref: pr.baseRefName },
        author: login(pr.author, "unknown"),
        created_at: day(pr.createdAt),
        updated_at: day(pr.updatedAt),
        additions: pr.additions,
        deletions: pr.deletions,
        changed_files: pr.changedFiles,
        labels: names(pr.labels),
        assignees: (pr.assignees?.nodes ?? []).map((a) => a.login),
        requested_reviewers: (pr.reviewRequests?.nodes ?? [])
            .filter((r) => r.requestedReviewer)
            .map(
                (r) =>
                    r.requestedReviewer.login ??
                    r.requestedReviewer.name ??
                    "unknown",
            ),
        reviews: (pr.reviews?.nodes ?? []).map((r) => ({
            user: login(r.author, "unknown"),
            state: r.state,
            body: r.body ?? "",
        })),
        checks_state: rollup.state ?? "UNKNOWN",
        node_id: pr.id,
    };
}

const formatPrRow = (pr) => ({
    number: pr.number,
    title: pr.title,
    state: pr.state.toLowerCase(),
    draft: pr.isDraft,
    url: pr.url,
    author: login(pr.author, "unknown"),
    head: pr.headRefName,
    base: pr.baseRefName,
    created_at: day(pr.createdAt),
    updated_at: day(pr.updatedAt),
    labels: names(pr.labels),
});

async function listPrs(gh, { state, limit = 10, base, author, query, cursor }) {
    if (author && !GITHUB_LOGIN_RE.test(author)) {
        return { error: "author must be a valid GitHub login" };
    }
    if (query !== undefined && !query.trim()) {
        return { error: "query must not be blank" };
    }
    if (cursor && query === undefined) {
        return { error: "cursor requires query search mode" };
    }
    state = state ?? (query !== undefined ? "all" : "open");
    const gqlState = { open: "OPEN", closed: "CLOSED", merged: "MERGED" }[
        state.toLowerCase()
    ];
    limit = clamp(limit, 1, 100);

    if (author || base || query !== undefined) {
        let native;
        if (query !== undefined) {
            native = buildScopedSearchQuery(query, {
                repository: REPO,
                kind: "pr",
                state,
                author,
                base,
            });
            if (typeof native !== "string") return native;
        } else {
            native = [
                `repo:${REPO}`,
                "is:pr",
                author && `author:${author}`,
                state !== "all" && `is:${state}`,
                base && `base:"${quote(base)}"`,
            ]
                .filter(Boolean)
                .join(" ");
        }
        const result = await gh.gql(
            `query SearchPullRequests($query: String!, $limit: Int!, $after: String) {
                search(query: $query, type: ISSUE, first: $limit, after: $after) {
                    issueCount
                    pageInfo { hasNextPage endCursor }
                    nodes {
                        ... on PullRequest {
                            number title state isDraft url author { login } headRefName baseRefName createdAt updatedAt
                            labels(first: 5) { nodes { name } }
                        }
                    }
                }
            }`,
            { query: native, limit, after: cursor ?? null },
        );
        if (result.error) {
            return { error: result.error, partial: result.partial ?? false };
        }
        const connection = result.data?.search ?? {};
        const nodes = connection.nodes ?? [];
        const prs = nodes.filter(Boolean).map(formatPrRow);
        const more = Boolean(connection.pageInfo?.hasNextPage);
        return {
            prs,
            count: prs.length,
            matched_total: connection.issueCount ?? 0,
            fetched: nodes.length,
            source_total: connection.issueCount ?? 0,
            truncated: more,
            next_cursor: more ? connection.pageInfo.endCursor : null,
            state,
            base: base ?? null,
            author: author ?? null,
        };
    }

    const result = await gh.gql(
        `query($owner: String!, $repo: String!, $limit: Int!, $states: [PullRequestState!]) {
            repository(owner: $owner, name: $repo) {
                pullRequests(first: $limit, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
                    totalCount
                    pageInfo { hasNextPage }
                    nodes {
                        number title state isDraft url author { login } headRefName baseRefName createdAt updatedAt
                        labels(first: 5) { nodes { name } }
                    }
                }
            }
        }`,
        {
            owner: OWNER,
            repo: NAME,
            limit,
            ...(gqlState && { states: [gqlState] }),
        },
    );
    if (result.error) return { error: result.error };
    const connection = result.data?.repository?.pullRequests ?? {};
    const nodes = connection.nodes ?? [];
    const prs = nodes.map(formatPrRow);
    return {
        prs,
        count: prs.length,
        matched_total: prs.length,
        fetched: nodes.length,
        source_total: connection.totalCount ?? 0,
        truncated: Boolean(connection.pageInfo?.hasNextPage),
        state,
        base: null,
        author: null,
    };
}

// Parsed JSON of a 200 REST response, else the tool-level failure.
async function restJson(gh, path, what, accept) {
    const res = await gh.get(`${API}/repos/${REPO}/${path}`, accept);
    if (res.error) return { failure: { error: res.error } };
    if (res.status !== 200) return { failure: httpFailure(res.status, what) };
    try {
        return { data: JSON.parse(res.text) };
    } catch {
        return { failure: { error: "GitHub request failed" } };
    }
}

async function getPrFiles(gh, number) {
    const { data, failure } = await restJson(
        gh,
        `pulls/${number}/files?per_page=100`,
        `PR #${number}`,
    );
    if (failure) return failure;
    const files = data.map((f) => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
        patch: f.patch || null,
    }));
    return {
        pr_number: number,
        files,
        count: files.length,
        total_additions: files.reduce(
            (n, f) => n + Number(f.additions || 0),
            0,
        ),
        total_deletions: files.reduce(
            (n, f) => n + Number(f.deletions || 0),
            0,
        ),
    };
}

async function getPrDiff(gh, number) {
    const res = await gh.get(
        `${API}/repos/${REPO}/pulls/${number}`,
        "application/vnd.github.v3.diff",
    );
    if (res.error) return { error: res.error };
    if (res.status !== 200) return httpFailure(res.status, `PR #${number}`);
    return { pr_number: number, diff: res.text };
}

async function getPrChecks(gh, number) {
    const result = await gh.gql(
        `query($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
                pullRequest(number: $number) {
                    commits(last: 1) {
                        nodes {
                            commit {
                                oid
                                statusCheckRollup {
                                    state
                                    contexts(first: 50) {
                                        nodes {
                                            ... on CheckRun { __typename name status conclusion detailsUrl }
                                            ... on StatusContext { __typename context state targetUrl }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, number },
    );
    if (result.error) return { error: result.error };
    const pr = result.data?.repository?.pullRequest;
    if (!pr) return notFound(`PR #${number}`);
    const commit = pr.commits?.nodes?.[0]?.commit;
    if (!commit) {
        return { pr_number: number, checks: [], overall_state: "UNKNOWN" };
    }
    const sha = (commit.oid ?? "").slice(0, 7);
    const rollup = commit.statusCheckRollup;
    if (!rollup) {
        return {
            pr_number: number,
            sha,
            checks: [],
            overall_state: "NO_CHECKS",
        };
    }
    const checks = [];
    for (const ctx of rollup.contexts?.nodes ?? []) {
        if (ctx?.__typename === "CheckRun") {
            checks.push({
                name: ctx.name,
                status: ctx.status,
                conclusion: ctx.conclusion,
                url: ctx.detailsUrl,
            });
        } else if (ctx?.__typename === "StatusContext") {
            checks.push({
                name: ctx.context,
                state: ctx.state,
                url: ctx.targetUrl,
            });
        }
    }
    return {
        pr_number: number,
        sha,
        overall_state: rollup.state ?? "UNKNOWN",
        checks,
        count: checks.length,
    };
}

async function getPrCommits(gh, number) {
    const { data, failure } = await restJson(
        gh,
        `pulls/${number}/commits?per_page=100`,
        `PR #${number}`,
    );
    if (failure) return failure;
    const commits = data.map((c) => ({
        sha: c.sha.slice(0, 7),
        full_sha: c.sha,
        message: c.commit.message.split("\n")[0].slice(0, 100),
        author: c.commit.author.name,
        date: day(c.commit.author.date),
        url: c.html_url,
    }));
    return { pr_number: number, commits, count: commits.length };
}

async function getReviewThreads(gh, number) {
    const result = await gh.gql(
        `query($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
                pullRequest(number: $number) {
                    reviewThreads(first: 100) {
                        nodes {
                            id isResolved isOutdated path line
                            comments(first: 5) { nodes { body author { login } createdAt } }
                        }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, number },
    );
    if (result.error) return { error: result.error };
    const pr = result.data?.repository?.pullRequest;
    if (!pr) return notFound(`PR #${number}`);
    const threads = (pr.reviewThreads?.nodes ?? []).map((t) => {
        const comments = t.comments?.nodes ?? [];
        return {
            id: t.id,
            resolved: t.isResolved,
            outdated: t.isOutdated,
            path: t.path ?? null,
            line: t.line ?? null,
            comments_count: comments.length,
            first_comment: comments[0]?.body ?? null,
            author: login(comments[0]?.author, "unknown"),
        };
    });
    return {
        pr_number: number,
        threads,
        total: threads.length,
        resolved: threads.filter((t) => t.resolved).length,
        unresolved: threads.filter((t) => !t.resolved).length,
    };
}

async function getReviewComments(gh, number) {
    const { data, failure } = await restJson(
        gh,
        `pulls/${number}/comments?per_page=100`,
        `PR #${number}`,
    );
    if (failure) return failure;
    const comments = data.map((c) => ({
        id: c.id,
        path: c.path,
        line: c.line || c.original_line || null,
        body: c.body,
        author: login(c.user, "unknown"),
        created_at: day(c.created_at),
        in_reply_to_id: c.in_reply_to_id ?? null,
        url: c.html_url,
    }));
    return { pr_number: number, comments, count: comments.length };
}

const repoPath = z
    .string()
    .min(1)
    .max(300)
    .refine(
        (path) => path.split("/").every((p) => p && p !== "." && p !== ".."),
        "Use a path relative to the repository root, such as gen.pollinations.ai/src/index.ts.",
    );

async function getFileAtRef(gh, path, ref) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const { data, failure } = await restJson(
        gh,
        `contents/${encoded}?ref=${encodeURIComponent(ref)}`,
        `File '${path}' at ref '${ref}'`,
    );
    if (failure) return failure;
    let content = "";
    if (data.encoding === "base64" && data.content) {
        try {
            const bytes = Uint8Array.from(atob(data.content), (c) =>
                c.charCodeAt(0),
            );
            content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
            content = "[Binary file or decoding error]";
        }
    }
    return {
        path,
        ref,
        content,
        size: data.size ?? 0,
        sha: (data.sha ?? "").slice(0, 7),
        url: data.html_url ?? "",
    };
}

// -------------------------------------------------------------- projects

const PROJECT_FIELDS = "id number title shortDescription url closed";

async function listProjects(gh, limit = 20) {
    const scopes = [
        [
            `query ListOrgProjects($org: String!, $limit: Int!) {
                organization(login: $org) {
                    projectsV2(first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) {
                        pageInfo { hasNextPage }
                        nodes { ${PROJECT_FIELDS} }
                    }
                }
            }`,
            { org: OWNER, limit },
            (d) => d?.organization,
            "organization",
        ],
        [
            `query ListRepoProjects($owner: String!, $repo: String!, $limit: Int!) {
                repository(owner: $owner, name: $repo) {
                    projectsV2(first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) {
                        pageInfo { hasNextPage }
                        nodes { ${PROJECT_FIELDS} }
                    }
                }
            }`,
            { owner: OWNER, repo: NAME, limit },
            (d) => d?.repository,
            "repository",
        ],
    ];
    const projects = [];
    let truncated = false;
    for (const [query, variables, pick, level] of scopes) {
        const result = await gh.gql(query, variables, { projects: true });
        if (result.error) continue;
        const connection = pick(result.data)?.projectsV2;
        if (!connection) continue;
        truncated ||= Boolean(connection.pageInfo?.hasNextPage);
        for (const p of connection.nodes ?? []) {
            if (!p || projects.some((e) => e.number === p.number)) continue;
            projects.push({
                id: p.id,
                number: p.number,
                title: p.title,
                description: p.shortDescription || "",
                url: p.url,
                closed: p.closed,
                level,
            });
        }
    }
    if (!projects.length) {
        return {
            projects: [],
            count: 0,
            message: `No projects found. ${PROJECT_ACCESS_ERROR}`,
        };
    }
    return {
        projects,
        count: projects.length,
        requested_per_scope: limit,
        truncated,
        truncation_note:
            "Organization and repository project lists are each bounded by the requested limit.",
    };
}

// The organization's board first, then the repository's.
async function findProject(gh, number, fragment, extraVars = {}) {
    const org = await gh.gql(
        `query Q($org: String!, $number: Int!${extraVars.limit ? ", $limit: Int!" : ""}) {
            organization(login: $org) { projectV2(number: $number) { ${fragment} } }
        }`,
        { org: OWNER, number, ...extraVars },
        { projects: true },
    );
    const project = org.error ? null : org.data?.organization?.projectV2;
    if (project) return { project };
    const repo = await gh.gql(
        `query Q($owner: String!, $repo: String!, $number: Int!${extraVars.limit ? ", $limit: Int!" : ""}) {
            repository(owner: $owner, name: $repo) { projectV2(number: $number) { ${fragment} } }
        }`,
        { owner: OWNER, repo: NAME, number, ...extraVars },
        { projects: true },
    );
    return {
        project: repo.data?.repository?.projectV2 ?? null,
        orgError: org.error,
    };
}

async function getProjectView(gh, number) {
    const fields = `fields(first: 20) {
        nodes {
            ... on ProjectV2Field { id name }
            ... on ProjectV2SingleSelectField { id name options { id name color } }
        }
    }`;
    const { project, orgError } = await findProject(
        gh,
        number,
        `id title shortDescription url closed ${fields}`,
    );
    if (!project) {
        if (orgError?.includes("Could not resolve")) {
            return {
                error: `Project #${number} not found. ${PROJECT_ACCESS_ERROR}`,
            };
        }
        return { error: `Project #${number} not found` };
    }
    const status = (project.fields?.nodes ?? []).find(
        (f) => f?.name === "Status" && f.options,
    );
    return {
        title: project.title,
        description: project.shortDescription || "",
        url: project.url,
        closed: project.closed,
        status_options: (status?.options ?? []).map((o) => ({
            name: o.name,
            color: o.color ?? null,
        })),
    };
}

async function listProjectItems(gh, number, status, limit = 50) {
    const { project } = await findProject(
        gh,
        number,
        `title items(first: $limit) {
            nodes {
                id
                content {
                    ... on Issue { number title state url labels(first: 3) { nodes { name } } }
                    ... on PullRequest { number title state url }
                }
                fieldValues(first: 10) {
                    nodes {
                        ... on ProjectV2ItemFieldSingleSelectValue {
                            name field { ... on ProjectV2SingleSelectField { name } }
                        }
                        ... on ProjectV2ItemFieldTextValue {
                            text field { ... on ProjectV2Field { name } }
                        }
                    }
                }
            }
        }`,
        { limit },
    );
    if (!project) return { error: `Project #${number} not found` };
    const items = [];
    for (const node of project.items?.nodes ?? []) {
        const content = node?.content;
        if (!content) continue;
        const itemStatus =
            (node.fieldValues?.nodes ?? []).find(
                (fv) => fv?.field?.name === "Status",
            )?.name ?? null;
        if (status && itemStatus !== status) continue;
        items.push({
            number: content.number,
            title: content.title,
            // Only issues select labels.
            type: content.labels ? "issue" : "pr",
            state: content.state.toLowerCase(),
            url: content.url,
            status: itemStatus,
            labels: names(content.labels),
        });
    }
    return {
        project: project.title,
        filter: status ?? null,
        count: items.length,
        items,
    };
}

async function getProjectItem(gh, projectNumber, issueNumber) {
    const result = await listProjectItems(gh, projectNumber, undefined, 100);
    if (result.error) return result;
    const item = result.items.find((i) => i.number === issueNumber);
    return item
        ? { item }
        : {
              error: `Issue #${issueNumber} not found in project #${projectNumber}`,
          };
}

// -------------------------------------------------------------- overview

async function getRepoOverview(gh, issuesLimit, includeProjects) {
    const result = await gh.gql(
        `query RepoOverview($owner: String!, $repo: String!, $issuesLimit: Int!) {
            repository(owner: $owner, name: $repo) {
                openIssues: issues(states: OPEN) { totalCount }
                closedIssues: issues(states: CLOSED) { totalCount }
                issues(first: $issuesLimit, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
                    nodes {
                        number title state url createdAt updatedAt
                        author { login }
                        labels(first: 5) { nodes { name } }
                        comments { totalCount }
                    }
                }
                labels(first: 50) { nodes { name color issues(states: OPEN) { totalCount } } }
                milestones(first: 20, states: OPEN, orderBy: {field: DUE_DATE, direction: ASC}) {
                    nodes {
                        title number dueOn progressPercentage
                        issues(states: OPEN) { totalCount }
                        closedIssues: issues(states: CLOSED) { totalCount }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, issuesLimit },
    );
    if (result.error) return { error: result.error };
    const repo = result.data?.repository;
    if (!repo) return { error: "Repository not found" };
    const overview = {
        issue_counts: {
            open: repo.openIssues?.totalCount ?? 0,
            closed: repo.closedIssues?.totalCount ?? 0,
        },
        recent_issues: (repo.issues?.nodes ?? []).map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state.toLowerCase(),
            url: i.url,
            created: day(i.createdAt),
            updated: day(i.updatedAt),
            author: login(i.author),
            labels: names(i.labels),
            comments: i.comments?.totalCount ?? 0,
        })),
        labels: [...(repo.labels?.nodes ?? [])]
            .sort((a, b) => b.issues.totalCount - a.issues.totalCount)
            .map((l) => ({
                name: l.name,
                color: l.color,
                open_issues: l.issues.totalCount,
            })),
        milestones: (repo.milestones?.nodes ?? []).map((m) => ({
            title: m.title,
            number: m.number,
            due: m.dueOn ? day(m.dueOn) : null,
            progress: m.progressPercentage ?? 0,
            open: m.issues.totalCount,
            closed: m.closedIssues.totalCount,
        })),
    };
    if (includeProjects) {
        const listed = await listProjects(gh, 100);
        if (!listed.error) {
            overview.projects = listed.projects.map((p) => ({
                number: p.number,
                title: p.title,
                url: p.url,
            }));
            overview.projects_truncated = listed.truncated ?? false;
        }
    }
    return overview;
}

// ----------------------------------------------- bulk fetchers (request mode)

async function fetchAllIssues(gh, limit, includeBody) {
    const result = await gh.gql(
        `query AllIssues($owner: String!, $repo: String!, $limit: Int!) {
            repository(owner: $owner, name: $repo) {
                open: issues(states: OPEN) { totalCount }
                closed: issues(states: CLOSED) { totalCount }
                issues(first: $limit, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
                    nodes {
                        number title ${includeBody ? "body" : ""} state url createdAt updatedAt
                        author { login }
                        labels(first: 5) { nodes { name } }
                        comments { totalCount }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, limit },
    );
    if (result.error) return { error: result.error };
    const repo = result.data?.repository ?? {};
    const items = (repo.issues?.nodes ?? []).map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state.toLowerCase(),
        url: i.url,
        created: day(i.createdAt),
        updated: day(i.updatedAt),
        author: login(i.author),
        labels: names(i.labels),
        comments: i.comments?.totalCount ?? 0,
        ...(includeBody && { body: i.body ?? "" }),
    }));
    return {
        counts: {
            open: repo.open?.totalCount ?? 0,
            closed: repo.closed?.totalCount ?? 0,
        },
        items,
        fetched: items.length,
    };
}

async function fetchIssuesByAuthor(gh, author, limit, includeBody) {
    const result = await gh.gql(
        `query SearchIssuesByAuthor($query: String!, $limit: Int!) {
            search(query: $query, type: ISSUE, first: $limit) {
                issueCount
                pageInfo { hasNextPage }
                nodes { ... on Issue { number title state url createdAt updatedAt author { login } labels(first: 5) { nodes { name } } comments { totalCount } ${includeBody ? "body" : ""} } }
            }
        }`,
        { query: `repo:${REPO} is:issue author:${author}`, limit },
    );
    if (result.error) {
        return { error: result.error, partial: result.partial ?? false };
    }
    const connection = result.data?.search ?? {};
    const items = (connection.nodes ?? []).filter(Boolean).map((node) => {
        const { body, ...rest } = formatIssueList(node);
        return includeBody ? { ...rest, body } : rest;
    });
    return {
        items,
        matched_total: connection.issueCount ?? 0,
        count: items.length,
        truncated: Boolean(connection.pageInfo?.hasNextPage),
        author,
    };
}

async function fetchCommits(gh, limit) {
    const result = await gh.gql(
        `query Commits($owner: String!, $repo: String!, $limit: Int!) {
            repository(owner: $owner, name: $repo) {
                defaultBranchRef {
                    target {
                        ... on Commit {
                            history(first: $limit) {
                                nodes { oid messageHeadline committedDate author { user { login } name } }
                            }
                        }
                    }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, limit },
    );
    if (result.error) return { error: result.error };
    const commits =
        result.data?.repository?.defaultBranchRef?.target?.history?.nodes ?? [];
    return {
        items: commits.map((c) => ({
            sha: c.oid.slice(0, 7),
            message: c.messageHeadline.slice(0, 100),
            author: c.author?.user?.login ?? c.author?.name ?? "unknown",
            date: day(c.committedDate),
        })),
    };
}

async function fetchRepoStats(gh) {
    const result = await gh.gql(
        `query RepoStats($owner: String!, $repo: String!) {
            repository(owner: $owner, name: $repo) {
                stargazerCount forkCount
                watchers { totalCount }
                issues(states: OPEN) { totalCount }
                closedIssues: issues(states: CLOSED) { totalCount }
                pullRequests(states: OPEN) { totalCount }
                mergedPRs: pullRequests(states: MERGED) { totalCount }
                releases { totalCount }
                createdAt pushedAt
                primaryLanguage { name }
            }
        }`,
        { owner: OWNER, repo: NAME },
    );
    if (result.error) return { error: result.error };
    const repo = result.data?.repository ?? {};
    return {
        stars: repo.stargazerCount ?? 0,
        forks: repo.forkCount ?? 0,
        watchers: repo.watchers?.totalCount ?? 0,
        open_issues: repo.issues?.totalCount ?? 0,
        closed_issues: repo.closedIssues?.totalCount ?? 0,
        open_prs: repo.pullRequests?.totalCount ?? 0,
        merged_prs: repo.mergedPRs?.totalCount ?? 0,
        releases: repo.releases?.totalCount ?? 0,
        created: day(repo.createdAt),
        last_push: day(repo.pushedAt),
        language: repo.primaryLanguage?.name ?? "unknown",
    };
}

async function fetchReleases(gh, limit) {
    const result = await gh.gql(
        `query Releases($owner: String!, $repo: String!, $limit: Int!) {
            repository(owner: $owner, name: $repo) {
                releases(first: $limit, orderBy: {field: CREATED_AT, direction: DESC}) {
                    nodes { name tagName publishedAt url isPrerelease }
                }
            }
        }`,
        { owner: OWNER, repo: NAME, limit },
    );
    if (result.error) return { error: result.error };
    return {
        items: (result.data?.repository?.releases?.nodes ?? []).map((r) => ({
            name: r.name || r.tagName,
            tag: r.tagName,
            published: r.publishedAt ? day(r.publishedAt) : "draft",
            url: r.url,
            prerelease: r.isPrerelease,
        })),
    };
}

async function fetchBranches(gh, limit) {
    const result = await gh.gql(
        `query Branches($owner: String!, $repo: String!, $limit: Int!) {
            repository(owner: $owner, name: $repo) {
                refs(first: $limit, refPrefix: "refs/heads/", orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) {
                    nodes { name target { ... on Commit { committedDate } } }
                }
                defaultBranchRef { name }
            }
        }`,
        { owner: OWNER, repo: NAME, limit },
    );
    if (result.error) return { error: result.error };
    const repo = result.data?.repository ?? {};
    const fallback = repo.defaultBranchRef?.name ?? "main";
    return {
        default: fallback,
        items: (repo.refs?.nodes ?? []).map((b) => ({
            name: b.name,
            is_default: b.name === fallback,
            last_commit: day(b.target?.committedDate),
        })),
    };
}

// ---------------------------------------------------------------- custom

// Keep the first value of each parameter we do not set, then pin paging.
function pagedUrl(url, limit, page) {
    url.searchParams.set("per_page", String(clamp(limit, 1, 100)));
    url.searchParams.set("page", String(page));
    return url;
}

async function restRequest(gh, url, extra) {
    const res = await gh.get(url.toString());
    const base = {
        mode: "rest",
        ...extra,
        page: Number(url.searchParams.get("page")),
        per_page: Number(url.searchParams.get("per_page")),
        truncated: url.searchParams.get("page") === "10",
    };
    if (res.error) return { ...base, error: "GitHub REST request failed" };
    if (res.status !== 200) {
        return { ...base, error: `GitHub API returned ${res.status}` };
    }
    try {
        return { ...base, data: JSON.parse(res.text) };
    } catch {
        return { ...base, error: "GitHub REST request failed" };
    }
}

async function customRequest(gh, args) {
    const {
        request = "",
        include_body: includeBody = false,
        graphql_query: graphqlQuery,
        rest_endpoint: restEndpoint,
        rest_url: restUrl,
        author,
        page = 1,
    } = args;
    let { limit = 50 } = args;

    if (author && !GITHUB_LOGIN_RE.test(author)) {
        return { error: "author must be a valid GitHub login" };
    }

    if (graphqlQuery) {
        if (hasGraphqlWrite(graphqlQuery)) {
            return { error: "Only read-only GraphQL queries are allowed" };
        }
        const result = await gh.gql(graphqlQuery, {
            owner: OWNER,
            repo: NAME,
            limit: clamp(limit, 1, 100),
        });
        const response = {
            mode: "graphql",
            query: graphqlQuery.slice(0, 200),
            data: result.data ?? null,
        };
        if (result.error) {
            response.error = result.error;
            response.partial = result.partial ?? false;
        }
        return response;
    }

    if (page < 1 || page > 10)
        return { error: "page must be between 1 and 10" };

    if (restUrl) {
        let url;
        try {
            url = new URL(restUrl);
        } catch {
            return {
                error: "rest_url must start with https://api.github.com/",
            };
        }
        if (!restUrl.startsWith(`${API}/`) || url.origin !== API) {
            return {
                error: "rest_url must start with https://api.github.com/",
            };
        }
        return restRequest(gh, pagedUrl(url, limit, page), { url: restUrl });
    }

    if (restEndpoint) {
        const endpoint = restEndpoint.replace(/^\/+|\/+$/g, "");
        const url = new URL(`${API}/repos/${REPO}/${endpoint}`);
        // Dot segments are resolved by URL parsing; refuse any that leave the repo.
        if (url.origin !== API || !url.pathname.startsWith(`/repos/${REPO}/`)) {
            return { error: `rest_endpoint must stay inside ${REPO}` };
        }
        return restRequest(gh, pagedUrl(url, limit, page), { endpoint });
    }

    const text = request.toLowerCase();
    limit = Math.min(limit, 100);
    const needsPrs = PR_INTENT_RE.test(text);
    let needsIssues = ISSUE_INTENT_RE.test(text);
    const needsCommits = ["commit", "contributor", "active", "activity"].some(
        (w) => text.includes(w),
    );
    const needsStats = ["stat", "health", "overview", "summary"].some((w) =>
        text.includes(w),
    );
    const needsReleases = text.includes("release");
    const needsBranches = text.includes("branch");
    const needsLabels = text.includes("label");
    if (
        !(
            needsIssues ||
            needsPrs ||
            needsCommits ||
            needsStats ||
            needsReleases ||
            needsBranches ||
            needsLabels
        )
    ) {
        needsIssues = true;
    }

    const data = {};
    if (needsIssues) {
        data.issues = author
            ? await fetchIssuesByAuthor(gh, author, limit, includeBody)
            : await fetchAllIssues(gh, limit, includeBody);
    }
    if (needsPrs) {
        const prState = /\bmerged\b/.test(text)
            ? "merged"
            : /\bclosed\b/.test(text)
              ? "closed"
              : /\bopen\b/.test(text)
                ? "open"
                : "all";
        data.pull_requests = await listPrs(gh, {
            limit,
            state: prState,
            author,
        });
    }
    if (needsCommits) data.commits = await fetchCommits(gh, limit);
    if (needsStats) data.repo_stats = await fetchRepoStats(gh);
    if (needsReleases) data.releases = await fetchReleases(gh, limit);
    if (needsBranches) data.branches = await fetchBranches(gh, limit);
    if (needsLabels) data.labels = await fetchLabels(gh);
    return {
        request,
        data,
        note: "Raw data provided. Analyze this to answer the user's question.",
    };
}

// ----------------------------------------------------------------- server

const issueNumber = z.number().int().min(1);
const limitOf = (def, max = 100) =>
    z.number().int().min(1).max(max).default(def);
const editIndex = z.number().int().min(0).optional();

function buildServer(env, fetchImpl, state, now) {
    const gh = makeClient(env, fetchImpl, state, now);
    const server = new McpServer(
        { name: "pollinations-github-mcp", version: "0.1.0" },
        {
            instructions: `Read-only access to issues, pull requests, projects and activity of ${REPO}.`,
            capabilities: { tools: {} },
        },
    );
    const annotations = {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
    };
    const tool = (name, description, shape, run) =>
        server.registerTool(
            name,
            { description, inputSchema: z.object(shape), annotations },
            async (args) => {
                const value = await run(args);
                const failed =
                    typeof value?.error === "string" && value.partial !== true;
                return {
                    content: [{ type: "text", text: JSON.stringify(value) }],
                    ...(failed && { isError: true }),
                };
            },
        );

    tool(
        "get_issue",
        "Get an issue: state, labels, assignees, sub-issues, parent. include_comments adds the last 5 comments.",
        {
            issue_number: issueNumber,
            include_comments: z.boolean().default(false),
        },
        async ({ issue_number, include_comments }) => {
            const found = await getIssueFull(
                gh,
                issue_number,
                include_comments ? 5 : 0,
            );
            if (found.error) {
                return found.not_found
                    ? {
                          ...found,
                          hint: "The issue doesn't exist. Ask the user if they meant a different number.",
                      }
                    : found;
            }
            const { issue } = found;
            const result = { issue };
            if (include_comments && issue.comments) {
                result.comments = issue.comments;
                delete issue.comments;
            }
            return result;
        },
    );
    tool(
        "get_issue_history",
        "Edit history of an issue: title changes and body edits. edit_index N returns the full diff of that edit (0 is most recent).",
        {
            issue_number: issueNumber,
            limit: limitOf(10),
            edit_index: editIndex,
        },
        ({ issue_number, limit, edit_index }) =>
            getEditHistory(gh, issue_number, false, limit, edit_index),
    );
    tool(
        "search_issues",
        "Search issues by keywords, or by native GitHub qualifiers in query (e.g. is:closed label:bug). Repository-scoped. Page with next_cursor in query mode.",
        {
            keywords: z.string().min(1).max(1000).optional(),
            query: z.string().max(1000).optional(),
            state: z.enum(["open", "closed", "all"]).optional(),
            limit: limitOf(10),
            cursor: z.string().max(500).optional(),
        },
        async ({ keywords, query, state, limit, cursor }) => {
            if (!keywords && query === undefined) {
                return {
                    error: "keywords or query required for 'search' action",
                };
            }
            const issues = await searchIssuesFull(gh, {
                keywords,
                state: state ?? (query !== undefined ? "all" : "open"),
                limit,
                query,
                cursor,
            });
            if (issues.error) return issues;
            return {
                issues: issues.items,
                count: issues.count,
                matched_total: issues.matched_total,
                query: query ?? keywords,
                state: state ?? null,
                truncated: issues.truncated,
                next_cursor: issues.next_cursor,
            };
        },
    );
    tool(
        "search_user_issues",
        "Issues submitted by a Discord user, matched on the exact '**Author:** name' line in the issue body.",
        {
            discord_username: z.string().min(1).max(100),
            state: z.enum(["open", "closed", "all"]).default("open"),
            limit: limitOf(10),
        },
        async ({ discord_username, state, limit }) => {
            const issues = await searchUserIssues(
                gh,
                discord_username,
                state,
                limit,
            );
            if (issues.error) return issues;
            return { issues, count: issues.length, discord_username };
        },
    );
    tool(
        "find_similar_issues",
        "Find open issues similar to keywords, to spot duplicates.",
        { keywords: z.string().min(1).max(1000), limit: limitOf(5) },
        async ({ keywords, limit }) => {
            const issues = await findSimilarIssues(gh, keywords, limit);
            if (issues.error) return issues;
            return {
                similar_issues: issues,
                count: issues.length,
                keywords,
                hint: "If any match, suggest adding a comment instead of creating a duplicate.",
            };
        },
    );
    tool(
        "list_labels",
        "List repository labels with open-issue counts, most used first. Page with next_cursor.",
        { limit: limitOf(50), cursor: z.string().max(500).optional() },
        ({ limit, cursor }) => fetchLabels(gh, limit, cursor),
    );
    tool(
        "list_milestones",
        "List repository milestones with progress. Page with next_cursor.",
        {
            state: z.enum(["open", "closed", "all"]).default("open"),
            limit: limitOf(100),
            cursor: z.string().max(500).optional(),
        },
        ({ state, limit, cursor }) => fetchMilestones(gh, state, limit, cursor),
    );
    tool(
        "get_sub_issues",
        "List the sub-issues of an issue.",
        { issue_number: issueNumber },
        async ({ issue_number }) => {
            const found = await getIssueFull(gh, issue_number, 0);
            if (found.error) return found;
            const { issue } = found;
            const subIssues = issue.sub_issues ?? [];
            return {
                parent_issue: { number: issue.number, title: issue.title },
                sub_issues: subIssues,
                count: subIssues.length,
                hint: subIssues.length
                    ? "Each sub-issue can be fetched with get_issue"
                    : "This issue has no sub-issues",
            };
        },
    );
    tool(
        "get_parent_issue",
        "Get the parent of a sub-issue.",
        { issue_number: issueNumber },
        async ({ issue_number }) => {
            const found = await getIssueFull(gh, issue_number, 0);
            if (found.error) return found;
            const { issue } = found;
            const ref = { number: issue.number, title: issue.title };
            return issue.parent_issue
                ? { issue: ref, parent_issue: issue.parent_issue }
                : {
                      issue: ref,
                      parent_issue: null,
                      message: `Issue #${issue_number} is not a sub-issue (has no parent)`,
                  };
        },
    );

    tool(
        "get_pr",
        "Get a pull request: state, branches, size, reviews, requested reviewers and check state.",
        { pr_number: issueNumber },
        ({ pr_number }) => getPr(gh, pr_number),
    );
    tool(
        "list_prs",
        "List pull requests by state, base branch, author, or native GitHub qualifiers in query (e.g. is:merged review:approved). Page with next_cursor in query mode.",
        {
            state: z.enum(["open", "closed", "merged", "all"]).optional(),
            limit: limitOf(10),
            base: z.string().min(1).max(250).optional(),
            author: z.string().max(39).optional(),
            query: z.string().max(1000).optional(),
            cursor: z.string().max(500).optional(),
        },
        (args) => listPrs(gh, args),
    );
    tool(
        "get_pr_files",
        "Files changed in a PR with per-file patches (first 100 files).",
        { pr_number: issueNumber },
        ({ pr_number }) => getPrFiles(gh, pr_number),
    );
    tool(
        "get_pr_diff",
        "Unified diff of a PR.",
        { pr_number: issueNumber },
        ({ pr_number }) => getPrDiff(gh, pr_number),
    );
    tool(
        "get_pr_checks",
        "CI checks and statuses of a PR's latest commit.",
        { pr_number: issueNumber },
        ({ pr_number }) => getPrChecks(gh, pr_number),
    );
    tool(
        "get_pr_commits",
        "Commits in a PR (first 100).",
        { pr_number: issueNumber },
        ({ pr_number }) => getPrCommits(gh, pr_number),
    );
    tool(
        "get_pr_threads",
        "Review threads of a PR with resolved state and first comment.",
        { pr_number: issueNumber },
        ({ pr_number }) => getReviewThreads(gh, pr_number),
    );
    tool(
        "get_pr_review_comments",
        "Inline review comments on a PR (first 100).",
        { pr_number: issueNumber },
        ({ pr_number }) => getReviewComments(gh, pr_number),
    );
    tool(
        "get_file_at_ref",
        "Read a file at a branch, tag or commit, e.g. a PR's head branch. Default ref is main.",
        {
            file_path: repoPath,
            ref: z.string().min(1).max(250).default("main"),
        },
        ({ file_path, ref }) => getFileAtRef(gh, file_path, ref),
    );
    tool(
        "get_pr_history",
        "Edit history of a PR: title changes and body edits. edit_index N returns the full diff of that edit (0 is most recent).",
        { pr_number: issueNumber, limit: limitOf(10), edit_index: editIndex },
        ({ pr_number, limit, edit_index }) =>
            getEditHistory(gh, pr_number, true, limit, edit_index),
    );

    tool(
        "list_projects",
        "List the organization's and repository's GitHub Projects (V2).",
        { limit: limitOf(50) },
        ({ limit }) => listProjects(gh, limit),
    );
    tool(
        "get_project",
        "View a project board: title, description and Status column options.",
        { project_number: issueNumber },
        async ({ project_number }) => {
            const view = await getProjectView(gh, project_number);
            return view.error
                ? {
                      ...view,
                      not_found: true,
                      hint: "Project doesn't exist. Use list_projects to see available projects.",
                  }
                : view;
        },
    );
    tool(
        "list_project_items",
        "List issues and PRs on a project board, optionally only those in one Status column.",
        {
            project_number: issueNumber,
            status: z.string().max(100).optional(),
            limit: limitOf(50),
        },
        async ({ project_number, status, limit }) => {
            const result = await listProjectItems(
                gh,
                project_number,
                status,
                limit,
            );
            return result.error
                ? {
                      ...result,
                      not_found: true,
                      hint: "Project doesn't exist or isn't accessible. Don't try other tools - just tell the user.",
                  }
                : result;
        },
    );
    tool(
        "get_project_item",
        "Get one issue or PR's status on a project board.",
        { project_number: issueNumber, issue_number: issueNumber },
        ({ project_number, issue_number }) =>
            getProjectItem(gh, project_number, issue_number),
    );

    tool(
        "get_repo_overview",
        "Repository summary in one call: issue counts, recent issues, labels, milestones, projects. Use first for context.",
        {
            issues_limit: limitOf(10, 50),
            include_projects: z.boolean().default(true),
        },
        ({ issues_limit, include_projects }) =>
            getRepoOverview(gh, issues_limit, include_projects),
    );

    tool(
        "github_request",
        `Read-only GitHub request for ${REPO}. Use exactly one mode: graphql_query (raw query; $owner, $repo and $limit are provided; mutations are refused), rest_endpoint (GET path relative to /repos/${REPO}/, e.g. actions/runs), rest_url (GET of any https://api.github.com/ URL), or request (plain-English fallback that fetches issues, PRs, commits, stats, releases, branches or labels by keyword).`,
        {
            graphql_query: z.string().min(1).max(20_000).optional(),
            rest_endpoint: z.string().min(1).max(1000).optional(),
            rest_url: z.string().min(1).max(2000).optional(),
            request: z.string().max(1000).optional(),
            author: z.string().max(39).optional(),
            page: z.number().int().min(1).max(10).default(1),
            include_body: z.boolean().default(false),
            limit: limitOf(50),
        },
        (args) => customRequest(gh, args),
    );
    return server;
}

export function createWorker({ fetchImpl, now = Date.now }) {
    const state = newState();
    return {
        async fetch(request, env) {
            if (new URL(request.url).pathname !== "/") {
                return new Response("Not found", { status: 404 });
            }
            const requestBody = await readMcpRequestBody(
                request,
                readRequestBody,
            );
            if (requestBody instanceof Response) return requestBody;
            const handler = createMcpHandler(
                () => buildServer(env, fetchImpl, state, now),
                {
                    onerror: (error) => console.error(error),
                },
            );
            return handler.fetch(request, requestBody);
        },
    };
}
