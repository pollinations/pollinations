// GitHub for Polli: App/PAT auth plus the github_issue, github_overview and
// github_custom tools. A 1:1 port of the old Python integration. Identity
// (who is asking, their role) comes from ctx, never from model arguments.
// Secrets arrive only through env var NAMES: GITHUB_APP_ID,
// GITHUB_INSTALLATION_ID, GITHUB_PRIVATE_KEY, POLLI_PAT, GITHUB_PROJECT_PAT.

import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { ROLES } from "./tools.js";

export const GITHUB_REPO = "pollinations/pollinations";
// Issue #6418 (Seed Upgrade Tracking) can be edited by anyone.
export const SEED_TRACKING_ISSUE = 6418;

const API = "https://api.github.com";
const TOKEN_REFRESH_BUFFER_MS = 300_000;
const READ_ONLY_PERMISSIONS = {
    contents: "read",
    issues: "read",
    pull_requests: "read",
    metadata: "read",
};
const CACHE_TTL_MS = 300_000;
const CACHE_MAX_ENTRIES = 512;

const b64url = (value) => Buffer.from(value).toString("base64url");

/** GitHub private key: inline PEM (escaped newlines ok) or a path to one. */
function loadPrivateKey(raw) {
    const value = (raw ?? "").trim();
    if (!value) return "";
    if (!value.includes("BEGIN") && existsSync(value))
        return readFileSync(value, "utf8");
    return value.replaceAll("\\n", "\n");
}

/**
 * Tokens for GitHub. App installation tokens (RS256 JWT, cached until five
 * minutes before expiry) win; POLLI_PAT is the fallback for ordinary calls and
 * GITHUB_PROJECT_PAT for Projects V2. readToken() is read-only, limited to one
 * repo, and never falls back to a PAT (a PAT cannot be narrowed).
 */
export function githubAuth({
    env = process.env,
    fetch: fetchFn = fetch,
    now = Date.now,
} = {}) {
    const appId = env.GITHUB_APP_ID;
    const installationId = env.GITHUB_INSTALLATION_ID;
    const privateKey = loadPrivateKey(env.GITHUB_PRIVATE_KEY);
    const hasApp = Boolean(appId && installationId && privateKey);
    const cache = new Map();

    const appJwt = () => {
        const seconds = Math.floor(now() / 1000);
        const data = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
            JSON.stringify({
                iat: seconds - 30,
                exp: seconds + 60,
                iss: appId,
            }),
        )}`;
        const signature = createSign("RSA-SHA256")
            .update(data)
            .sign(privateKey)
            .toString("base64url");
        return `${data}.${signature}`;
    };

    async function appToken(readOnlyRepo) {
        if (!hasApp) return null;
        const key = readOnlyRepo ?? "";
        const hit = cache.get(key);
        if (hit && now() < hit.expiresAt - TOKEN_REFRESH_BUFFER_MS)
            return hit.token;
        try {
            const response = await fetchFn(
                `${API}/app/installations/${installationId}/access_tokens`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${appJwt()}`,
                        Accept: "application/vnd.github+json",
                        "X-GitHub-Api-Version": "2022-11-28",
                        "Content-Type": "application/json",
                    },
                    body: readOnlyRepo
                        ? JSON.stringify({
                              repositories: [readOnlyRepo],
                              permissions: READ_ONLY_PERMISSIONS,
                          })
                        : undefined,
                    signal: AbortSignal.timeout(15_000),
                },
            );
            if (response.status !== 201) return null;
            const { token } = await response.json();
            cache.set(key, { token, expiresAt: now() + 3_600_000 });
            return token;
        } catch {
            return null;
        }
    }

    return {
        hasAuth: () => hasApp || Boolean(env.POLLI_PAT),
        async token({ forProjects = false } = {}) {
            const token = await appToken();
            if (token) return token;
            if (forProjects) return env.GITHUB_PROJECT_PAT || null;
            return env.POLLI_PAT || null;
        },
        readToken: (repoName = GITHUB_REPO.split("/")[1]) => appToken(repoName),
    };
}

// --- search query scoping ---------------------------------------------------

const LOGIN_RE = /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const QUALIFIER_RE =
    /(?:^|(?<=[\s(]))(repo|org|user|owner|is|state|author|base|label|milestone):("[^"]*"|[^\s()]+)/gi;
const PR_INTENT_RE = /\bprs?\b|\bpull requests?\b|\bmerge(?:d)?\b/i;
const ISSUE_INTENT_RE =
    /\bissues?\b|\bspam\b|\bstale\b|\bbugs?\b|\breports?\b/i;

/** Keeps native GitHub search syntax while pinning repository and item kind. */
export function buildScopedSearchQuery(
    nativeQuery,
    { repository, kind, state, author, base },
) {
    const qualifiers = {};
    for (const [, key, value] of nativeQuery.matchAll(QUALIFIER_RE)) {
        const name = key.toLowerCase();
        qualifiers[name] = [
            ...(qualifiers[name] ?? []),
            value.replace(/^"|"$/g, "").toLowerCase(),
        ];
    }
    const repos = qualifiers.repo ?? [];
    // org:/user:/owner: widen the search beyond the pinned repository.
    if (
        qualifiers.org ||
        qualifiers.user ||
        qualifiers.owner ||
        repos.some((value) => value !== repository.toLowerCase())
    )
        return {
            error: "query repo qualifier conflicts with the configured repository",
        };
    const kinds = new Set(qualifiers.is ?? []);
    const conflicting = kind === "pr" ? ["issue"] : ["pr", "pull-request"];
    if (conflicting.some((value) => kinds.has(value)))
        return { error: `query must target ${kind}s, not the other item kind` };
    const stateValues = ["open", "closed", "merged"].filter(
        (value) => kinds.has(value) || (qualifiers.state ?? []).includes(value),
    );
    const wanted = state?.toLowerCase();
    if (
        wanted &&
        wanted !== "all" &&
        stateValues.length &&
        !stateValues.includes(wanted)
    )
        return { error: "query state qualifier conflicts with state filter" };
    if (author && qualifiers.author)
        return { error: "query author qualifier conflicts with author filter" };
    if (base && qualifiers.base)
        return { error: "query base qualifier conflicts with base filter" };

    const native = nativeQuery.trim();
    const parts = [`repo:${repository}`, `is:${kind}`];
    if (native) parts.push(`(${native})`);
    if (wanted && wanted !== "all" && !stateValues.length)
        parts.push(`is:${wanted}`);
    if (author) parts.push(`author:${author}`);
    if (base)
        parts.push(
            `base:"${base.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
        );
    return parts.join(" ");
}

// --- projects -------------------------------------------------------------

const PROJECT_FIELDS = "id number title shortDescription url closed";

/**
 * Organization and repository ProjectV2 boards, deduplicated by number.
 * `run(query, variables)` is a GraphQL caller holding the project token.
 */
export async function listProjects(run, owner, repoName, limit) {
    const projects = [];
    let truncated = false;
    const scopes = [
        [
            `query ListOrgProjects($org: String!, $limit: Int!) { organization(login: $org) { projectsV2(first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${PROJECT_FIELDS} } } } }`,
            { org: owner, limit },
            "organization",
        ],
        [
            `query ListRepoProjects($owner: String!, $repo: String!, $limit: Int!) { repository(owner: $owner, name: $repo) { projectsV2(first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${PROJECT_FIELDS} } } } }`,
            { owner, repo: repoName, limit },
            "repository",
        ],
    ];
    for (const [query, variables, level] of scopes) {
        const result = await run(query, variables);
        const connection = result.error
            ? null
            : result.data?.[level]?.projectsV2;
        if (!connection) continue;
        truncated ||= Boolean(connection.pageInfo?.hasNextPage);
        for (const p of connection.nodes ?? [])
            if (p && !projects.some((known) => known.number === p.number))
                projects.push({
                    id: p.id,
                    number: p.number,
                    title: p.title,
                    description: p.shortDescription ?? "",
                    url: p.url,
                    closed: p.closed,
                    level,
                });
    }
    if (!projects.length)
        return {
            projects: [],
            count: 0,
            message:
                "No projects found. Either GITHUB_PROJECT_PAT is not set, or the organization has no ProjectV2 boards.",
        };
    return {
        projects,
        count: projects.length,
        requested_per_scope: limit,
        truncated,
        truncation_note:
            "Organization and repository project lists are each bounded by the requested limit.",
    };
}

// --- formatting -------------------------------------------------------------

const day = (value) => (value ? value.slice(0, 10) : "");
const login = (actor) => actor?.login ?? "ghost";
const names = (connection) => (connection?.nodes ?? []).map((n) => n.name);
const clamp = (value, low, high) =>
    Math.min(Math.max(Number(value) || low, low), high);

function formatIssueList(issue) {
    return {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        state: issue.state.toLowerCase(),
        url: issue.url,
        created_at: day(issue.createdAt),
        author: login(issue.author),
        labels: names(issue.labels),
        comments_count: issue.comments?.totalCount ?? 0,
    };
}

const refOf = (issue) => ({
    number: issue.number,
    title: issue.title,
    state: issue.state.toLowerCase(),
    url: issue.url,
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
    if (issue.comments?.nodes)
        result.comments = issue.comments.nodes.map((c) => ({
            id: c.databaseId,
            author: login(c.author),
            body: c.body,
            created_at: day(c.createdAt),
        }));
    if (issue.subIssues?.totalCount > 0) {
        result.sub_issues = issue.subIssues.nodes.map(refOf);
        result.sub_issues_count = issue.subIssues.totalCount;
    }
    if (issue.subIssuesSummary)
        result.sub_issues_summary = {
            total: issue.subIssuesSummary.total ?? 0,
            completed: issue.subIssuesSummary.completed ?? 0,
            percent_completed: issue.subIssuesSummary.percentCompleted ?? 0,
        };
    if (issue.parent) result.parent_issue = refOf(issue.parent);
    return result;
}

const ISSUE_FIELDS = `number title body state url createdAt author { login }
    labels(first: 5) { nodes { name } } comments { totalCount }`;

// --- attribution ------------------------------------------------------------

/** Footer a Discord-made comment ends with; ownership is checked against it. */
export const commentFooter = (author) =>
    `\n\n---\n**From:** \`${author}\`\n\n*Added via Discord*`;
const withFooter = (text, author) => `${text}${commentFooter(author)}`;
/** Footer a Discord-made PR comment (and posted AI review) ends with. */
export const prCommentFooter = (author) =>
    `\n\n---\n**From:** \`${author}\` • *via Discord*`;
const ownsComment = (body, requester) =>
    Boolean(
        requester &&
            [commentFooter(requester), prCommentFooter(requester)].some(
                (footer) => body?.endsWith(footer),
            ),
    );

export function buildIssueBody({
    description,
    reporter,
    reporterId,
    messageUrl,
}) {
    let author = `\`${reporter}\``;
    if (reporterId) author += ` (UID: \`${reporterId}\`)`;
    let body = `${description}\n\n---\n**Author:** ${author}`;
    if (messageUrl) body += `\n**Source:** [View on Discord](${messageUrl})`;
    return body;
}

// --- tools ------------------------------------------------------------------

const ACTION_ROLE = {
    get: ROLES.member,
    get_history: ROLES.member,
    search: ROLES.member,
    search_user: ROLES.member,
    find_similar: ROLES.member,
    list_labels: ROLES.member,
    list_milestones: ROLES.member,
    get_sub_issues: ROLES.member,
    get_parent: ROLES.member,
    create: ROLES.member,
    comment: ROLES.member,
    edit_comment: ROLES.member,
    delete_comment: ROLES.member,
    close: ROLES.collaborator,
    reopen: ROLES.collaborator,
    label: ROLES.collaborator,
    unlabel: ROLES.collaborator,
    assign: ROLES.collaborator,
    unassign: ROLES.collaborator,
    edit: ROLES.admin,
    milestone: ROLES.admin,
    lock: ROLES.admin,
    link: ROLES.admin,
    create_sub_issue: ROLES.admin,
    add_sub_issue: ROLES.admin,
    remove_sub_issue: ROLES.admin,
};
// `edit` is offered to everyone because issue 6418 may be edited by anyone;
// run() still demands admin for every other issue.
const OFFERED = { ...ACTION_ROLE, edit: ROLES.member };

const LINK_TEXT = {
    duplicate: "Duplicate of",
    related: "Related to",
    blocks: "Blocks",
    blocked_by: "Blocked by",
    parent: "Parent issue:",
    child: "Child issue of",
};
const LOCK_REASONS = new Set(["off-topic", "too heated", "resolved", "spam"]);

/**
 * @param {{auth: ReturnType<typeof githubAuth>, fetch?: typeof fetch,
 *          config?: {repo?: string, now?: () => number}}} options
 */
export function githubTools({ auth, fetch: fetchFn = fetch, config = {} }) {
    const repo = config.repo ?? GITHUB_REPO;
    const [owner, repoName] = repo.split("/");
    const now = config.now ?? Date.now;
    const cache = new Map();
    const issueUrl = (number) => `https://github.com/${repo}/issues/${number}`;
    const comments = `/repos/${repo}/issues`;

    const cached = async (key, load) => {
        const hit = cache.get(key);
        if (hit && hit.expiresAt > now()) return hit.value;
        const value = await load();
        if (!value.error) {
            for (const [stale, entry] of cache)
                if (entry.expiresAt <= now()) cache.delete(stale);
            // Map order is insertion order: drop the oldest entry when full.
            if (cache.size >= CACHE_MAX_ENTRIES)
                cache.delete(cache.keys().next().value);
            cache.set(key, { value, expiresAt: now() + CACHE_TTL_MS });
        }
        return value;
    };

    async function gql(
        query,
        variables,
        { readOnly = false, forProjects = false } = {},
    ) {
        const token = readOnly
            ? await auth.readToken(repoName)
            : await auth.token({ forProjects });
        if (!token)
            return {
                error: forProjects
                    ? "ProjectV2 access requires GitHub App with project permissions OR GITHUB_PROJECT_PAT with 'project' scope."
                    : "GitHub token not configured",
            };
        const headers = {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        };
        if (query.includes("subIssue") || query.includes("parent"))
            headers["GraphQL-Features"] = "sub_issues";
        try {
            const response = await fetchFn(`${API}/graphql`, {
                method: "POST",
                headers,
                body: JSON.stringify(
                    variables ? { query, variables } : { query },
                ),
                signal: AbortSignal.timeout(15_000),
            });
            if (response.status !== 200)
                return { error: `GitHub API error ${response.status}` };
            const payload = await response.json();
            if (payload.errors)
                return {
                    data: payload.data,
                    error: payload.errors
                        .map((e) => e.message ?? "GraphQL error")
                        .join("; "),
                    partial: payload.data != null,
                };
            return { data: payload.data };
        } catch {
            return { error: "GitHub request failed" };
        }
    }

    /** One REST call; resolves {status, data} or {error}. */
    async function rest(method, path, body, token) {
        const timeout =
            method === "GET"
                ? 15_000
                : method === "POST" && path === comments
                  ? 60_000
                  : 10_000;
        const url = path.startsWith("http") ? path : `${API}${path}`;
        // The write token never leaves this repository, however the path is
        // spelled (`..`, `%2e%2e`): only the read-only token may go elsewhere.
        if (!token && !new URL(url).pathname.startsWith(`/repos/${repo}/`))
            return { error: "Request outside the configured repository" };
        const bearer = token ?? (await auth.token());
        if (!bearer) return { error: "GitHub token not configured" };
        try {
            const response = await fetchFn(url, {
                method,
                headers: {
                    Authorization: `Bearer ${bearer}`,
                    Accept: "application/vnd.github+json",
                    "X-GitHub-Api-Version": "2022-11-28",
                    ...(body === undefined
                        ? {}
                        : { "Content-Type": "application/json" }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(timeout),
            });
            const text = await response.text();
            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch {
                // non-JSON body: status alone decides
            }
            return { status: response.status, data };
        } catch {
            return { error: "GitHub request failed" };
        }
    }

    /** A REST write: {success, ...} with per-status messages. */
    async function write(method, path, body, ok, success, errors = {}) {
        const result = await rest(method, path, body);
        if (result.error) return { success: false, error: result.error };
        if (ok.includes(result.status))
            return { success: true, ...success(result.data) };
        return {
            success: false,
            error:
                errors[result.status] ?? `GitHub API error: ${result.status}`,
        };
    }

    // --- reads ---

    async function getIssueFull(number, commentsCount = 5) {
        const result = await gql(
            `query GetIssueFull($owner: String!, $repo: String!, $number: Int!, $commentsCount: Int!) {
              repository(owner: $owner, name: $repo) {
                issue(number: $number) {
                  number title body state url createdAt updatedAt
                  author { login }
                  labels(first: 10) { nodes { name } }
                  assignees(first: 5) { nodes { login } }
                  comments(last: $commentsCount) { totalCount nodes { databaseId author { login } body createdAt } }
                  subIssues(first: 50) { totalCount nodes { number title state url } }
                  subIssuesSummary { total completed percentCompleted }
                  parent { number title state url }
                }
              }
            }`,
            { owner, repo: repoName, number, commentsCount },
        );
        if (result.error) return { error: result.error };
        const issue = result.data?.repository?.issue;
        return issue
            ? formatIssueFull(issue)
            : { error: `Issue #${number} not found` };
    }

    async function searchIssuesFull({ keywords, state, limit, query, cursor }) {
        if (query != null && !query.trim())
            return { error: "query must not be blank" };
        if (cursor && query == null)
            return { error: "cursor requires query search mode" };
        const scoped = buildScopedSearchQuery(query ?? keywords, {
            repository: repo,
            kind: "issue",
            state,
        });
        if (typeof scoped !== "string") return scoped;
        const result = await gql(
            `query SearchIssuesFull($query: String!, $limit: Int!, $after: String) {
              search(query: $query, type: ISSUE, first: $limit, after: $after) {
                issueCount
                pageInfo { hasNextPage endCursor }
                nodes { ... on Issue { number title body state url createdAt updatedAt author { login }
                  labels(first: 5) { nodes { name } } comments { totalCount } } }
              }
            }`,
            {
                query: scoped,
                limit: clamp(limit, 1, 100),
                after: cursor ?? null,
            },
        );
        if (result.error)
            return { error: result.error, partial: result.partial ?? false };
        const connection = result.data?.search;
        if (!connection)
            return {
                items: [],
                count: 0,
                matched_total: 0,
                truncated: false,
                next_cursor: null,
            };
        const items = connection.nodes.filter(Boolean).map(formatIssueList);
        const more = Boolean(connection.pageInfo?.hasNextPage);
        return {
            items,
            count: items.length,
            matched_total: connection.issueCount ?? 0,
            truncated: more,
            next_cursor: more ? connection.pageInfo.endCursor : null,
        };
    }

    async function findSimilar(keywords, limit) {
        const scoped = buildScopedSearchQuery(keywords, {
            repository: repo,
            kind: "issue",
            state: "open",
        });
        if (typeof scoped !== "string") return [scoped];
        const result = await gql(
            `query FindSimilar($query: String!, $limit: Int!) {
              search(query: $query, type: ISSUE, first: $limit) {
                nodes { ... on Issue { ${ISSUE_FIELDS} } }
              }
            }`,
            { query: scoped, limit },
        );
        if (result.error) return [{ error: result.error }];
        return (result.data?.search?.nodes ?? [])
            .filter(Boolean)
            .map(formatIssueList)
            .map((issue) => ({ ...issue, labels: issue.labels.slice(0, 3) }));
    }

    // Names on an issue's Author line: `ada`, or `ada`, `bea` for several.
    const authorNames = (line) => {
        const match = line.trim().match(/^\*\*Authors?:\*\*\s*(.*)$/);
        if (!match) return [];
        return match[1]
            .replace(/\s*\(UID:[^)]*\)\s*$/, "")
            .split(",")
            .map((name) => name.trim().replace(/^`|`$/g, "").toLowerCase());
    };

    async function searchUserIssues(username, state, limit) {
        const wanted = clamp(limit, 1, 100);
        const stateFilter =
            state === "open"
                ? "is:open"
                : state === "closed"
                  ? "is:closed"
                  : "";
        const escaped = username
            .replaceAll("\\", "\\\\")
            .replaceAll('"', '\\"');
        const query = `repo:${repo} is:issue ${stateFilter} "**Author:**" "${escaped}"`;
        const matches = [];
        let cursor = null;
        for (let page = 0; page < 10; page++) {
            const result = await gql(
                `query SearchUserIssues($query: String!, $limit: Int!, $after: String) {
                  search(query: $query, type: ISSUE, first: $limit, after: $after) {
                    pageInfo { hasNextPage endCursor }
                    nodes { ... on Issue { ${ISSUE_FIELDS} } }
                  }
                }`,
                { query, limit: 100, after: cursor },
            );
            if (result.error) return [{ error: result.error }];
            const connection = result.data?.search ?? {};
            for (const node of connection.nodes ?? []) {
                if (!node) continue;
                const issue = formatIssueList(node);
                if (
                    issue.body
                        .split("\n")
                        .some((line) =>
                            authorNames(line).includes(username.toLowerCase()),
                        )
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

    async function getEditHistory(
        number,
        { limit = 10, editIndex, isPr = false },
    ) {
        if (editIndex != null && editIndex < 0)
            return { error: "edit_index must be zero or greater" };
        const kind = isPr ? "pullRequest" : "issue";
        const result = await gql(
            `query GetEditHistory($owner: String!, $repo: String!, $number: Int!, $limit: Int!) {
              repository(owner: $owner, name: $repo) {
                ${kind}(number: $number) {
                  number title createdAt author { login }
                  userContentEdits(first: $limit) { totalCount nodes { editedAt editor { login } diff } }
                  timelineItems(first: 50, itemTypes: [RENAMED_TITLE_EVENT]) {
                    nodes { ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle } }
                  }
                }
              }
            }`,
            { owner, repo: repoName, number, limit: Math.min(limit, 100) },
        );
        if (result.error) return { error: result.error };
        const data = result.data?.repository?.[kind];
        if (!data)
            return { error: `${isPr ? "PR" : "Issue"} #${number} not found` };
        const titleChanges = (data.timelineItems?.nodes ?? [])
            .filter(Boolean)
            .map((e) => ({
                date: e.createdAt.slice(0, 16).replace("T", " "),
                by: login(e.actor),
                from: e.previousTitle,
                to: e.currentTitle,
            }));
        const edits = data.userContentEdits?.nodes ?? [];
        if (editIndex != null && editIndex >= edits.length)
            return {
                error: `edit_index ${editIndex} is outside the ${edits.length} fetched edit(s)`,
            };
        const bodyEdits = edits.flatMap((edit, index) => {
            if (!edit) return [];
            const diff = edit.diff ?? "(no diff available)";
            return [
                {
                    index,
                    date: edit.editedAt.slice(0, 16).replace("T", " "),
                    by: login(edit.editor),
                    diff:
                        index === editIndex || diff.length <= 500
                            ? diff
                            : `${diff.slice(0, 500)}...`,
                    truncated: editIndex !== index && diff.length > 500,
                },
            ];
        });
        return {
            number: data.number,
            current_title: data.title,
            type: isPr ? "PR" : "Issue",
            author: login(data.author),
            created: day(data.createdAt),
            title_changes: titleChanges,
            title_change_count: titleChanges.length,
            body_edits: bodyEdits,
            body_edit_count: data.userContentEdits?.totalCount ?? 0,
            has_edits: titleChanges.length > 0 || bodyEdits.length > 0,
        };
    }

    const fetchLabels = ({ limit = 50, after = null } = {}) => {
        const size = clamp(limit, 1, 100);
        return cached(`labels:${size}:${after ?? ""}`, async () => {
            const result = await gql(
                `query Labels($owner: String!, $repo: String!, $limit: Int!, $after: String) {
                  repository(owner: $owner, name: $repo) {
                    labels(first: $limit, after: $after) {
                      pageInfo { hasNextPage endCursor }
                      nodes { name color issues(states: OPEN) { totalCount } }
                    }
                  }
                }`,
                { owner, repo: repoName, limit: size, after },
            );
            if (result.error) return { error: result.error };
            const connection = result.data?.repository?.labels ?? {};
            const labels = (connection.nodes ?? [])
                .map((l) => ({
                    name: l.name,
                    color: l.color,
                    open_issues: l.issues.totalCount,
                }))
                .sort((a, b) => b.open_issues - a.open_issues);
            return {
                labels,
                count: labels.length,
                truncated: Boolean(connection.pageInfo?.hasNextPage),
                next_cursor: connection.pageInfo?.endCursor ?? null,
            };
        });
    };

    const fetchMilestones = ({
        state = "open",
        limit = 100,
        after = null,
    } = {}) => {
        const size = clamp(limit, 1, 100);
        const upper = state.toUpperCase();
        return cached(
            `milestones:${upper}:${size}:${after ?? ""}`,
            async () => {
                const result = await gql(
                    `query Milestones($owner: String!, $repo: String!, $states: [MilestoneState!], $limit: Int!, $after: String) {
                  repository(owner: $owner, name: $repo) {
                    milestones(first: $limit, after: $after, states: $states, orderBy: {field: DUE_DATE, direction: ASC}) {
                      pageInfo { hasNextPage endCursor }
                      nodes { title description state number dueOn progressPercentage
                        issues(states: OPEN) { totalCount } closedIssues: issues(states: CLOSED) { totalCount } }
                    }
                  }
                }`,
                    {
                        owner,
                        repo: repoName,
                        states: upper === "ALL" ? ["OPEN", "CLOSED"] : [upper],
                        limit: size,
                        after,
                    },
                );
                if (result.error) return { error: result.error };
                const connection = result.data?.repository?.milestones ?? {};
                const milestones = (connection.nodes ?? []).map((m) => ({
                    title: m.title,
                    description: m.description ?? "",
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
            },
        );
    };

    // --- writes ---

    const nodeId = async (number) => {
        const result = await gql(
            `query GetIssueId($owner: String!, $repo: String!, $number: Int!) {
              repository(owner: $owner, name: $repo) { issue(number: $number) { id } }
            }`,
            { owner, repo: repoName, number },
        );
        return result.error
            ? { error: result.error }
            : { id: result.data?.repository?.issue?.id };
    };

    async function subIssue(kind, parent, child) {
        const parentId = await nodeId(parent);
        if (!parentId.id)
            return {
                success: false,
                error: parentId.error ?? `Parent issue #${parent} not found`,
            };
        const childId = await nodeId(child);
        if (!childId.id)
            return {
                success: false,
                error: childId.error ?? `Child issue #${child} not found`,
            };
        const name = kind === "add" ? "addSubIssue" : "removeSubIssue";
        const result = await gql(
            `mutation SubIssue($parentId: ID!, $childId: ID!) {
              ${name}(input: {issueId: $parentId, subIssueId: $childId}) {
                issue { number title } subIssue { number title }
              }
            }`,
            { parentId: parentId.id, childId: childId.id },
        );
        if (result.error) return { success: false, error: result.error };
        const data = result.data?.[name];
        if (!data)
            return { success: false, error: `Failed to ${kind} sub-issue` };
        return kind === "add"
            ? {
                  success: true,
                  parent: { number: parent, title: data.issue?.title },
                  child: { number: child, title: data.subIssue?.title },
                  message: `Added #${child} as sub-issue of #${parent}`,
              }
            : {
                  success: true,
                  parent: { number: parent },
                  removed_child: { number: child },
                  message: `Removed #${child} from #${parent}'s sub-issues`,
              };
    }

    async function createIssue({ title, description }, ctx) {
        if (!auth.hasAuth?.() && !(await auth.token()))
            return { success: false, error: "GitHub token not configured" };
        const messageUrl =
            ctx.messageUrl ??
            (ctx.guildId && ctx.channelId && ctx.messageId
                ? `https://discord.com/channels/${ctx.guildId}/${ctx.channelId}/${ctx.messageId}`
                : undefined);
        // No labels: external workflows label new issues.
        return write(
            "POST",
            comments,
            {
                title,
                body: buildIssueBody({
                    description,
                    reporter: ctx.username ?? "Discord User",
                    reporterId: ctx.userId,
                    messageUrl,
                }),
            },
            [201],
            (data) => ({ issue_url: data.html_url, issue_number: data.number }),
        );
    }

    const addComment = (number, text, author) =>
        write(
            "POST",
            `${comments}/${number}/comments`,
            { body: withFooter(text, author) },
            [201],
            () => ({ issue_url: issueUrl(number) }),
            {
                403: "Permission denied - check bot's GitHub token permissions",
                404: `Issue #${number} not found`,
            },
        );

    /** Loads a comment and refuses unless the requester wrote it via Discord. */
    async function ownedComment(commentId, requester, verb) {
        if (!requester)
            return {
                success: false,
                error: `You can only ${verb} comments you originally requested`,
            };
        const found = await rest("GET", `${comments}/comments/${commentId}`);
        if (found.error) return { success: false, error: found.error };
        if (found.status !== 200)
            return { success: false, error: `Comment ${commentId} not found` };
        if (!ownsComment(found.data?.body, requester))
            return {
                success: false,
                error: `You can only ${verb} comments you originally requested`,
            };
        return null;
    }

    const issueResult =
        (number, extra = {}) =>
        () => ({
            issue_number: number,
            ...extra,
            issue_url: issueUrl(number),
        });

    async function milestoneNumber(name) {
        const result = await rest(
            "GET",
            `/repos/${repo}/milestones?per_page=100`,
        );
        return (
            (result.data ?? []).find?.(
                (m) => m.title.toLowerCase() === name.toLowerCase(),
            )?.number ?? null
        );
    }

    async function issueAction(args, ctx) {
        const action = String(args.action ?? "").toLowerCase();
        const needed = ACTION_ROLE[action];
        if (needed === undefined)
            return {
                error: `Unknown action: ${action}. Valid: ${Object.keys(ACTION_ROLE).join(", ")}`,
            };
        // Numbers end up in REST paths and comment text: positive integers only.
        for (const key of ["issue_number", "comment_id", "child_issue_number"])
            if (
                args[key] != null &&
                !(Number.isSafeInteger(args[key]) && args[key] > 0)
            )
                return { error: `${key} must be a positive integer` };
        if (
            args.related_issues != null &&
            !(
                Array.isArray(args.related_issues) &&
                args.related_issues.every(
                    (n) => Number.isSafeInteger(n) && n > 0,
                )
            )
        )
            return { error: "related_issues must be positive integers" };
        const seedEdit =
            action === "edit" && args.issue_number === SEED_TRACKING_ISSUE;
        if (!seedEdit && (ctx.role ?? ROLES.member) < needed) {
            const level = needed === ROLES.admin ? "admin" : "collaborator";
            return {
                error: `The '${action}' action requires ${level} permissions. Ask a team member with access!`,
            };
        }
        const number = args.issue_number;
        const requester = ctx.username ?? "Discord User";
        const missing = (text, ...values) =>
            values.every(Boolean) ? null : { error: text };

        switch (action) {
            case "get": {
                const bad = missing(
                    "issue_number required for 'get' action",
                    number,
                );
                if (bad) return bad;
                const issue = await getIssueFull(
                    number,
                    args.include_comments ? 5 : 0,
                );
                if (issue.error)
                    return issue.error === `Issue #${number} not found`
                        ? {
                              error: issue.error,
                              not_found: true,
                              hint: "The issue doesn't exist. Ask the user if they meant a different number.",
                          }
                        : issue;
                const result = { issue };
                if (args.include_comments && issue.comments)
                    result.comments = issue.comments;
                delete issue.comments;
                return result;
            }
            case "get_history":
                return (
                    missing(
                        "issue_number required for 'get_history' action",
                        number,
                    ) ??
                    getEditHistory(number, {
                        limit: args.limit || 10,
                        editIndex: args.edit_index,
                    })
                );
            case "search": {
                if (!args.keywords && args.query == null)
                    return {
                        error: "keywords or query required for 'search' action",
                    };
                const state =
                    args.state || (args.query != null ? "all" : "open");
                const found = await searchIssuesFull({
                    keywords: args.keywords,
                    state,
                    limit: args.limit ?? 10,
                    query: args.query,
                    cursor: args.cursor,
                });
                if (found.error) return found;
                return {
                    issues: found.items,
                    count: found.count,
                    matched_total: found.matched_total,
                    query: args.query || args.keywords,
                    state: args.state,
                    truncated: found.truncated,
                    next_cursor: found.next_cursor,
                };
            }
            case "search_user": {
                if (!args.discord_username)
                    return {
                        error: "discord_username required for 'search_user' action",
                    };
                const issues = await searchUserIssues(
                    args.discord_username,
                    args.state || "open",
                    args.limit ?? 10,
                );
                return {
                    issues,
                    count: issues.length,
                    discord_username: args.discord_username,
                };
            }
            case "find_similar": {
                if (!args.keywords)
                    return {
                        error: "keywords required for 'find_similar' action",
                    };
                const issues = await findSimilar(
                    args.keywords,
                    clamp(args.limit || 5, 1, 100),
                );
                return {
                    similar_issues: issues,
                    count: issues.length,
                    keywords: args.keywords,
                    hint: "If any match, suggest adding a comment instead of creating a duplicate.",
                };
            }
            case "list_labels":
                return fetchLabels({
                    limit: args.limit ?? 50,
                    after: args.cursor ?? null,
                });
            case "list_milestones":
                return fetchMilestones({
                    state: args.state || "open",
                    limit: args.limit ?? 100,
                    after: args.cursor ?? null,
                });
            case "get_sub_issues":
            case "get_parent": {
                const bad = missing(
                    `issue_number required for '${action}' action`,
                    number,
                );
                if (bad) return bad;
                const issue = await getIssueFull(number, 0);
                if (issue.error) return issue;
                const head = { number: issue.number, title: issue.title };
                if (action === "get_sub_issues") {
                    const subs = issue.sub_issues ?? [];
                    return {
                        parent_issue: head,
                        sub_issues: subs,
                        count: subs.length,
                        hint: subs.length
                            ? "Each sub-issue can be fetched with action='get'"
                            : "This issue has no sub-issues",
                    };
                }
                return issue.parent_issue
                    ? { issue: head, parent_issue: issue.parent_issue }
                    : {
                          issue: head,
                          parent_issue: null,
                          message: `Issue #${number} is not a sub-issue (has no parent)`,
                      };
            }
            case "create":
                return (
                    missing(
                        "title and description required for 'create' action",
                        args.title,
                        args.description,
                    ) ?? createIssue(args, ctx)
                );
            case "comment":
                return (
                    missing(
                        "issue_number and comment required for 'comment' action",
                        number,
                        args.comment,
                    ) ?? addComment(number, args.comment, requester)
                );
            case "edit_comment":
            case "delete_comment": {
                const editing = action === "edit_comment";
                const bad = editing
                    ? missing(
                          "comment_id and body required for 'edit_comment' action",
                          args.comment_id,
                          args.body,
                      )
                    : missing(
                          "comment_id required for 'delete_comment' action",
                          args.comment_id,
                      );
                if (bad) return bad;
                const refused = await ownedComment(
                    args.comment_id,
                    ctx.username,
                    editing ? "edit" : "delete",
                );
                if (refused) return refused;
                const done = () => ({ comment_id: args.comment_id });
                const errors = {
                    403: `Permission denied - can only ${editing ? "edit" : "delete"} bot's own comments`,
                    404: `Comment ${args.comment_id} not found`,
                };
                // The footer is re-applied so the author keeps ownership of an edited comment.
                return editing
                    ? write(
                          "PATCH",
                          `${comments}/comments/${args.comment_id}`,
                          { body: withFooter(args.body, requester) },
                          [200],
                          done,
                          errors,
                      )
                    : write(
                          "DELETE",
                          `${comments}/comments/${args.comment_id}`,
                          undefined,
                          [204],
                          done,
                          errors,
                      );
            }
            case "close": {
                const bad = missing(
                    "issue_number required for 'close' action",
                    number,
                );
                if (bad) return bad;
                if (args.comment)
                    await addComment(number, args.comment, requester);
                return write(
                    "PATCH",
                    `${comments}/${number}`,
                    {
                        state: "closed",
                        state_reason:
                            (args.reason ?? "completed") === "completed"
                                ? "completed"
                                : "not_planned",
                    },
                    [200],
                    issueResult(number),
                );
            }
            case "reopen": {
                const bad = missing(
                    "issue_number required for 'reopen' action",
                    number,
                );
                if (bad) return bad;
                if (args.comment)
                    await addComment(number, args.comment, requester);
                return write(
                    "PATCH",
                    `${comments}/${number}`,
                    { state: "open" },
                    [200],
                    issueResult(number),
                );
            }
            case "edit": {
                const bad = missing(
                    "issue_number required for 'edit' action",
                    number,
                );
                if (bad) return bad;
                if (!args.title && !args.body)
                    return {
                        success: false,
                        error: "Nothing to update - provide title or body",
                    };
                const payload = {
                    ...(args.title ? { title: args.title } : {}),
                    ...(args.body ? { body: args.body } : {}),
                };
                return write(
                    "PATCH",
                    `${comments}/${number}`,
                    payload,
                    [200],
                    issueResult(number, { updated: Object.keys(payload) }),
                );
            }
            case "label": {
                const bad = missing(
                    "issue_number and labels required for 'label' action",
                    number,
                    args.labels?.length,
                );
                if (bad) return bad;
                return write(
                    "POST",
                    `${comments}/${number}/labels`,
                    { labels: args.labels },
                    [200, 201],
                    issueResult(number, { labels_added: args.labels }),
                );
            }
            case "unlabel": {
                const bad = missing(
                    "issue_number and labels required for 'unlabel' action",
                    number,
                    args.labels?.length,
                );
                if (bad) return bad;
                const results = await Promise.all(
                    args.labels.map(async (label) => {
                        const r = await rest(
                            "DELETE",
                            `${comments}/${number}/labels/${encodeURIComponent(label)}`,
                        );
                        return {
                            label,
                            ok: [200, 204].includes(r.status),
                            why: r.error ?? String(r.status),
                        };
                    }),
                );
                const removed = results.filter((r) => r.ok).map((r) => r.label);
                const errors = results
                    .filter((r) => !r.ok)
                    .map((r) => `${r.label}: ${r.why}`);
                return {
                    success: removed.length > 0,
                    issue_number: number,
                    labels_removed: removed,
                    errors: errors.length ? errors : null,
                    issue_url: issueUrl(number),
                };
            }
            case "assign": {
                const bad = missing(
                    "issue_number and assignees required for 'assign' action",
                    number,
                    args.assignees?.length,
                );
                if (bad) return bad;
                return write(
                    "POST",
                    `${comments}/${number}/assignees`,
                    { assignees: args.assignees },
                    [200, 201],
                    issueResult(number, { assignees_added: args.assignees }),
                    {
                        403: "Permission denied - the bot's GitHub token doesn't have write access to this repository",
                        404: `Issue #${number} not found or user doesn't exist`,
                    },
                );
            }
            case "unassign": {
                const bad = missing(
                    "issue_number and assignees required for 'unassign' action",
                    number,
                    args.assignees?.length,
                );
                if (bad) return bad;
                return write(
                    "DELETE",
                    `${comments}/${number}/assignees`,
                    { assignees: args.assignees },
                    [200],
                    issueResult(number, { assignees_removed: args.assignees }),
                );
            }
            case "milestone": {
                const bad = missing(
                    "issue_number and milestone required for 'milestone' action",
                    number,
                    args.milestone,
                );
                if (bad) return bad;
                const remove = ["none", "null", "remove"].includes(
                    args.milestone.toLowerCase(),
                );
                const target = remove
                    ? null
                    : await milestoneNumber(args.milestone);
                if (!remove && target == null)
                    return {
                        success: false,
                        error: `Milestone '${args.milestone}' not found`,
                    };
                return write(
                    "PATCH",
                    `${comments}/${number}`,
                    { milestone: target },
                    [200],
                    issueResult(number, {
                        milestone: remove ? null : args.milestone,
                    }),
                );
            }
            case "lock": {
                if (!number || typeof args.lock !== "boolean")
                    return {
                        error: "issue_number and lock (true/false) required for 'lock' action",
                    };
                const reason = String(args.reason ?? "").replaceAll("_", " ");
                const body =
                    args.lock && LOCK_REASONS.has(reason)
                        ? { lock_reason: reason }
                        : undefined;
                return write(
                    args.lock ? "PUT" : "DELETE",
                    `${comments}/${number}/lock`,
                    body,
                    [204],
                    issueResult(
                        number,
                        args.lock
                            ? {
                                  locked: true,
                                  reason: body?.lock_reason ?? null,
                              }
                            : { locked: false },
                    ),
                );
            }
            case "link": {
                const bad = missing(
                    "issue_number, related_issues, and relationship required for 'link' action",
                    number,
                    args.related_issues?.length,
                    args.relationship,
                );
                if (bad) return bad;
                const prefix = LINK_TEXT[args.relationship] ?? "Related to";
                const refs = args.related_issues.map((n) => `#${n}`).join(" ");
                const result = await addComment(
                    number,
                    `**${prefix}** ${refs}`,
                    requester,
                );
                return result.success
                    ? {
                          ...result,
                          relationship: args.relationship,
                          linked_issues: args.related_issues,
                      }
                    : result;
            }
            case "create_sub_issue": {
                const bad = missing(
                    "issue_number (parent), title, and description required for 'create_sub_issue' action",
                    number,
                    args.title,
                    args.description,
                );
                if (bad) return bad;
                const created = await createIssue(args, ctx);
                if (!created.success) return created;
                const linked = await subIssue(
                    "add",
                    number,
                    created.issue_number,
                );
                return linked.success
                    ? {
                          success: true,
                          issue_number: created.issue_number,
                          issue_url: created.issue_url,
                          parent_issue: number,
                          message: `Created #${created.issue_number} as sub-issue of #${number}`,
                      }
                    : {
                          success: true,
                          partial: true,
                          issue_number: created.issue_number,
                          issue_url: created.issue_url,
                          parent_issue: number,
                          link_error: linked.error,
                          message: `Issue #${created.issue_number} created but failed to link as sub-issue of #${number}`,
                      };
            }
            default: {
                // add_sub_issue / remove_sub_issue
                const bad = missing(
                    `issue_number (parent) and child_issue_number required for '${action}' action`,
                    number,
                    args.child_issue_number,
                );
                return (
                    bad ??
                    subIssue(
                        action === "add_sub_issue" ? "add" : "remove",
                        number,
                        args.child_issue_number,
                    )
                );
            }
        }
    }

    // --- overview ---

    const listOwnProjects = (limit) =>
        listProjects(
            (query, variables) => gql(query, variables, { forProjects: true }),
            owner,
            repoName,
            limit,
        );

    async function repoOverview({ issuesLimit = 10, includeProjects = true }) {
        const result = await gql(
            `query RepoOverview($owner: String!, $repo: String!, $issuesLimit: Int!) {
              repository(owner: $owner, name: $repo) {
                openIssues: issues(states: OPEN) { totalCount }
                closedIssues: issues(states: CLOSED) { totalCount }
                issues(first: $issuesLimit, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
                  nodes { number title state url createdAt updatedAt author { login } labels(first: 5) { nodes { name } } comments { totalCount } }
                }
                labels(first: 50) { nodes { name color issues(states: OPEN) { totalCount } } }
                milestones(first: 20, states: OPEN, orderBy: {field: DUE_DATE, direction: ASC}) {
                  nodes { title number dueOn progressPercentage issues(states: OPEN) { totalCount } closedIssues: issues(states: CLOSED) { totalCount } }
                }
              }
            }`,
            { owner, repo: repoName, issuesLimit },
        );
        if (result.error) return { error: result.error };
        const data = result.data?.repository;
        if (!data) return { error: "Repository not found" };
        const overview = {
            issue_counts: {
                open: data.openIssues?.totalCount ?? 0,
                closed: data.closedIssues?.totalCount ?? 0,
            },
            recent_issues: (data.issues?.nodes ?? []).map((i) => ({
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
            labels: (data.labels?.nodes ?? [])
                .map((l) => ({
                    name: l.name,
                    color: l.color,
                    open_issues: l.issues.totalCount,
                }))
                .sort((a, b) => b.open_issues - a.open_issues),
            milestones: (data.milestones?.nodes ?? []).map((m) => ({
                title: m.title,
                number: m.number,
                due: m.dueOn ? day(m.dueOn) : null,
                progress: m.progressPercentage ?? 0,
                open: m.issues.totalCount,
                closed: m.closedIssues.totalCount,
            })),
        };
        if (includeProjects) {
            const projects = await listOwnProjects(100);
            if (!projects.error) {
                overview.projects = projects.projects.map((p) => ({
                    number: p.number,
                    title: p.title,
                    url: p.url,
                }));
                overview.projects_truncated = projects.truncated ?? false;
            }
        }
        return overview;
    }

    // --- custom (read-only) ---

    const repoQuery = async (query, variables = {}) =>
        gql(query, { owner, repo: repoName, ...variables });

    async function fetchAllIssues(limit, includeBody) {
        const result = await repoQuery(
            `query AllIssues($owner: String!, $repo: String!, $limit: Int!) {
              repository(owner: $owner, name: $repo) {
                open: issues(states: OPEN) { totalCount }
                closed: issues(states: CLOSED) { totalCount }
                issues(first: $limit, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
                  nodes { number title ${includeBody ? "body" : ""} state url createdAt updatedAt author { login } labels(first: 5) { nodes { name } } comments { totalCount } }
                }
              }
            }`,
            { limit },
        );
        if (result.error) return { error: result.error };
        const data = result.data?.repository ?? {};
        const items = (data.issues?.nodes ?? []).map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state.toLowerCase(),
            url: i.url,
            created: day(i.createdAt),
            updated: day(i.updatedAt),
            author: login(i.author),
            labels: names(i.labels),
            comments: i.comments?.totalCount ?? 0,
            ...(includeBody ? { body: i.body ?? "" } : {}),
        }));
        return {
            counts: {
                open: data.open?.totalCount ?? 0,
                closed: data.closed?.totalCount ?? 0,
            },
            items,
            fetched: items.length,
        };
    }

    async function issuesByAuthor(author, limit, includeBody) {
        const result = await repoQuery(
            `query SearchIssuesByAuthor($query: String!, $limit: Int!) {
              search(query: $query, type: ISSUE, first: $limit) {
                issueCount
                pageInfo { hasNextPage }
                nodes { ... on Issue { number title state url createdAt updatedAt author { login } labels(first: 5) { nodes { name } } comments { totalCount } ${includeBody ? "body" : ""} } }
              }
            }`,
            { query: `repo:${repo} is:issue author:${author}`, limit },
        );
        if (result.error)
            return { error: result.error, partial: result.partial ?? false };
        const connection = result.data?.search ?? {};
        const items = (connection.nodes ?? []).filter(Boolean).map((node) => {
            const item = formatIssueList(node);
            if (!includeBody) delete item.body;
            return item;
        });
        return {
            items,
            matched_total: connection.issueCount ?? 0,
            count: items.length,
            truncated: Boolean(connection.pageInfo?.hasNextPage),
            author,
        };
    }

    const prItem = (pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state.toLowerCase(),
        draft: pr.isDraft,
        url: pr.url,
        author: pr.author?.login ?? "unknown",
        head: pr.headRefName,
        base: pr.baseRefName,
        created_at: day(pr.createdAt),
        updated_at: day(pr.updatedAt),
        labels: names(pr.labels),
    });
    const PR_STATES = {
        open: ["OPEN"],
        closed: ["CLOSED"],
        merged: ["MERGED"],
    };

    // With no author, the repository's PRs, most recently updated first, and
    // the repository total (source_total), as the old Polli listed them.
    async function recentPrs(state, limit) {
        const result = await repoQuery(
            `query RecentPullRequests($owner: String!, $repo: String!, $limit: Int!, $states: [PullRequestState!]) {
              repository(owner: $owner, name: $repo) {
                pullRequests(first: $limit, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
                  totalCount
                  pageInfo { hasNextPage }
                  nodes { number title state isDraft url author { login } headRefName baseRefName createdAt updatedAt labels(first: 5) { nodes { name } } }
                }
              }
            }`,
            { limit: clamp(limit, 1, 100), states: PR_STATES[state] ?? null },
        );
        if (result.error)
            return { error: result.error, partial: result.partial ?? false };
        const connection = result.data?.repository?.pullRequests ?? {};
        const prs = (connection.nodes ?? []).filter(Boolean).map(prItem);
        return {
            prs,
            count: prs.length,
            matched_total: prs.length,
            source_total: connection.totalCount ?? 0,
            truncated: Boolean(connection.pageInfo?.hasNextPage),
            state,
            author: null,
        };
    }

    async function listPrs({
        state = "all",
        limit = 10,
        author,
        query,
        cursor,
    }) {
        if (author && !LOGIN_RE.test(author))
            return { error: "author must be a valid GitHub login" };
        const scoped = buildScopedSearchQuery(query ?? "", {
            repository: repo,
            kind: "pr",
            state,
            author,
        });
        if (typeof scoped !== "string") return scoped;
        const result = await gql(
            `query SearchPullRequests($query: String!, $limit: Int!, $after: String) {
              search(query: $query, type: ISSUE, first: $limit, after: $after) {
                issueCount
                pageInfo { hasNextPage endCursor }
                nodes { ... on PullRequest { number title state isDraft url author { login } headRefName baseRefName createdAt updatedAt labels(first: 5) { nodes { name } } } }
              }
            }`,
            {
                query: scoped,
                limit: clamp(limit, 1, 100),
                after: cursor ?? null,
            },
        );
        if (result.error)
            return { error: result.error, partial: result.partial ?? false };
        const connection = result.data?.search ?? {};
        const prs = (connection.nodes ?? []).filter(Boolean).map(prItem);
        const more = Boolean(connection.pageInfo?.hasNextPage);
        return {
            prs,
            count: prs.length,
            matched_total: connection.issueCount ?? 0,
            truncated: more,
            next_cursor: more ? connection.pageInfo.endCursor : null,
            state,
            author: author ?? null,
        };
    }

    async function fetchCommits(limit) {
        const result = await repoQuery(
            `query Commits($owner: String!, $repo: String!, $limit: Int!) {
              repository(owner: $owner, name: $repo) {
                defaultBranchRef { target { ... on Commit { history(first: $limit) { nodes { oid messageHeadline committedDate author { user { login } name } } } } } }
              }
            }`,
            { limit },
        );
        if (result.error) return { error: result.error };
        const nodes =
            result.data?.repository?.defaultBranchRef?.target?.history?.nodes ??
            [];
        return {
            items: nodes.map((c) => ({
                sha: c.oid.slice(0, 7),
                message: c.messageHeadline.slice(0, 100),
                author: c.author?.user?.login ?? c.author?.name ?? "unknown",
                date: day(c.committedDate),
            })),
        };
    }

    async function fetchStats() {
        const result = await repoQuery(
            `query RepoStats($owner: String!, $repo: String!) {
              repository(owner: $owner, name: $repo) {
                stargazerCount forkCount watchers { totalCount }
                issues(states: OPEN) { totalCount } closedIssues: issues(states: CLOSED) { totalCount }
                pullRequests(states: OPEN) { totalCount } mergedPRs: pullRequests(states: MERGED) { totalCount }
                releases { totalCount } createdAt pushedAt primaryLanguage { name }
              }
            }`,
        );
        if (result.error) return { error: result.error };
        const r = result.data?.repository ?? {};
        return {
            stars: r.stargazerCount ?? 0,
            forks: r.forkCount ?? 0,
            watchers: r.watchers?.totalCount ?? 0,
            open_issues: r.issues?.totalCount ?? 0,
            closed_issues: r.closedIssues?.totalCount ?? 0,
            open_prs: r.pullRequests?.totalCount ?? 0,
            merged_prs: r.mergedPRs?.totalCount ?? 0,
            releases: r.releases?.totalCount ?? 0,
            created: day(r.createdAt),
            last_push: day(r.pushedAt),
            language: r.primaryLanguage?.name ?? "unknown",
        };
    }

    async function fetchReleases(limit) {
        const result = await repoQuery(
            `query Releases($owner: String!, $repo: String!, $limit: Int!) {
              repository(owner: $owner, name: $repo) {
                releases(first: $limit, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { name tagName publishedAt url isPrerelease } }
              }
            }`,
            { limit },
        );
        if (result.error) return { error: result.error };
        return {
            items: (result.data?.repository?.releases?.nodes ?? []).map(
                (r) => ({
                    name: r.name || r.tagName,
                    tag: r.tagName,
                    published: r.publishedAt ? day(r.publishedAt) : "draft",
                    url: r.url,
                    prerelease: r.isPrerelease,
                }),
            ),
        };
    }

    async function fetchBranches(limit) {
        const result = await repoQuery(
            `query Branches($owner: String!, $repo: String!, $limit: Int!) {
              repository(owner: $owner, name: $repo) {
                refs(first: $limit, refPrefix: "refs/heads/", orderBy: {field: TAG_COMMIT_DATE, direction: DESC}) { nodes { name target { ... on Commit { committedDate } } } }
                defaultBranchRef { name }
              }
            }`,
            { limit },
        );
        if (result.error) return { error: result.error };
        const data = result.data?.repository ?? {};
        const fallback = data.defaultBranchRef?.name ?? "main";
        return {
            default: fallback,
            items: (data.refs?.nodes ?? []).map((b) => ({
                name: b.name,
                is_default: b.name === fallback,
                last_commit: day(b.target?.committedDate),
            })),
        };
    }

    /** Page size and page applied last, replacing whatever the model put in the URL. */
    const paged = (url, limit, page) => {
        const parsed = new URL(url);
        parsed.searchParams.set("per_page", String(clamp(limit, 1, 100)));
        parsed.searchParams.set("page", String(page));
        return parsed.toString();
    };

    async function customRequest(args) {
        const {
            request = "",
            include_body: includeBody = false,
            graphql_query: graphqlQuery,
            rest_endpoint: restEndpoint,
            rest_url: restUrl,
            author,
        } = args;
        const limit = args.limit ?? 50;
        const page = args.page ?? 1;
        if (author && !LOGIN_RE.test(author))
            return { error: "author must be a valid GitHub login" };

        if (graphqlQuery) {
            // The model writes this query, so it runs with the read-only token:
            // GitHub refuses writes and other repos, however it is spelled.
            const result = await gql(
                graphqlQuery,
                { owner, repo: repoName, limit: clamp(limit, 1, 100) },
                { readOnly: true },
            );
            return {
                mode: "graphql",
                query: graphqlQuery.slice(0, 200),
                data: result.data,
                ...(result.error
                    ? { error: result.error, partial: result.partial ?? false }
                    : {}),
            };
        }

        if (!Number.isInteger(page) || page < 1 || page > 10)
            return { error: "page must be between 1 and 10" };

        const restMode = async (url, label) => {
            const token = await auth.readToken(repoName);
            if (!token)
                return { ...label, error: "GitHub token not configured" };
            const result = await rest(
                "GET",
                paged(url, limit, page),
                undefined,
                token,
            );
            const outcome = result.error
                ? { error: result.error }
                : result.status === 200
                  ? { data: result.data }
                  : { error: `GitHub API returned ${result.status}` };
            return {
                mode: "rest",
                ...label,
                page,
                per_page: clamp(limit, 1, 100),
                truncated: page === 10,
                ...outcome,
            };
        };

        if (restUrl) {
            let parsed;
            try {
                parsed = new URL(restUrl);
            } catch {
                return {
                    error: "rest_url must start with https://api.github.com/",
                };
            }
            if (!restUrl.startsWith(`${API}/`) || parsed.origin !== API)
                return {
                    error: "rest_url must start with https://api.github.com/",
                };
            return restMode(restUrl, { url: restUrl });
        }
        if (restEndpoint) {
            const endpoint = restEndpoint.replace(/^\/+|\/+$/g, "");
            if (
                endpoint
                    .split(/[/?#]/)
                    .some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))
            )
                return {
                    error: "rest_endpoint must not contain . or .. segments",
                };
            return restMode(`${API}/repos/${repo}/${endpoint}`, { endpoint });
        }

        const text = request.toLowerCase();
        const cap = Math.min(limit, 100);
        const wants = {
            prs: PR_INTENT_RE.test(text),
            issues: ISSUE_INTENT_RE.test(text),
            commits: ["commit", "contributor", "active", "activity"].some((w) =>
                text.includes(w),
            ),
            stats: ["stat", "health", "overview", "summary"].some((w) =>
                text.includes(w),
            ),
            releases: text.includes("release"),
            branches: text.includes("branch"),
            labels: text.includes("label"),
        };
        if (!Object.values(wants).some(Boolean)) wants.issues = true;

        const data = {};
        if (wants.issues)
            data.issues = author
                ? await issuesByAuthor(author, cap, includeBody)
                : await fetchAllIssues(cap, includeBody);
        if (wants.prs) {
            const state = /\bmerged\b/.test(text)
                ? "merged"
                : /\bclosed\b/.test(text)
                  ? "closed"
                  : /\bopen\b/.test(text)
                    ? "open"
                    : "all";
            data.pull_requests = author
                ? await listPrs({ state, limit: cap, author })
                : await recentPrs(state, cap);
        }
        if (wants.commits) data.commits = await fetchCommits(cap);
        if (wants.stats) data.repo_stats = await fetchStats();
        if (wants.releases) data.releases = await fetchReleases(cap);
        if (wants.branches) data.branches = await fetchBranches(cap);
        if (wants.labels) data.labels = await fetchLabels();
        return {
            request,
            data,
            note: "Raw data provided. Analyze this to answer the user's question.",
        };
    }

    // --- tool definitions ---

    const str = (description) => ({ type: "string", description });
    const int = (description, extra = {}) => ({
        type: "integer",
        description,
        ...extra,
    });
    const strs = (description) => ({
        type: "array",
        items: { type: "string" },
        description,
    });

    const github_issue = {
        name: "github_issue",
        description: `Issue operations on ${repo}.

Actions:
- get: Get issue (issue_number, include_comments)
- get_history: Get edit history - title changes and body edits (issue_number, edit_index=N for full diff of specific edit)
- search: Search issues (keywords or native GitHub query; state)
- search_user: User's issues by discord username (discord_username, state)
- find_similar: Find potential DUPLICATES before creating new issue (keywords, limit)
- list_labels / list_milestones: List available
- create: New issue (title, description)
- comment: Add comment WITHOUT closing (issue_number, comment) - don't use if closing!
- edit_comment / delete_comment: Modify your own comments (comment_id, body)
- get_sub_issues/get_parent: Sub-issue hierarchy
- close: Close WITH comment in ONE call (issue_number, reason, comment) [collaborator]
- reopen: Reopen issue (issue_number, comment) [collaborator]
- label/unlabel: Manage labels (issue_number, labels) [collaborator]
- assign/unassign: Manage assignees (issue_number, assignees) [collaborator]
- edit: Edit title/body (issue_number, title, body) [admin; anyone on #${SEED_TRACKING_ISSUE}]
- milestone: Set milestone (issue_number, milestone) [admin]
- lock: Lock/unlock (issue_number, lock, reason) [admin]
- link: Link issues (issue_number, related_issues, relationship) [admin]
- create_sub_issue/add_sub_issue/remove_sub_issue: Manage sub-issues [admin]`,
        parameters: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: [],
                    description: "Issue operation to perform.",
                },
                issue_number: int(
                    "Issue number (for get, close, comment, edit, label, assign, etc.)",
                ),
                cursor: str(
                    "Returned next_cursor for native-query search, labels, or milestones; keep the same filters.",
                ),
                edit_index: int(
                    "For get_history: fetched edit index, zero is most recent.",
                    { minimum: 0 },
                ),
                keywords: str("Search terms (for search, find_similar)"),
                query: str(
                    "For search: native GitHub qualifiers, e.g. is:closed label:bug. Repository-scoped; no implicit open filter.",
                ),
                state: {
                    type: "string",
                    enum: ["open", "closed", "all"],
                    description: "Filter state (for search actions)",
                },
                title: str("Issue title (for create, edit)"),
                description: str("Issue body/description (for create)"),
                body: str("New body text (for edit, edit_comment)"),
                comment: str("Comment text (for comment, close, reopen)"),
                reason: {
                    type: "string",
                    enum: [
                        "completed",
                        "not_planned",
                        "duplicate",
                        "off-topic",
                        "too_heated",
                        "resolved",
                        "spam",
                    ],
                    description:
                        "Close reason (for close) or lock reason (for lock)",
                },
                labels: strs("Labels (for label, unlabel)"),
                assignees: strs("GitHub usernames (for assign, unassign)"),
                milestone: str("Milestone name or 'none' (for milestone)"),
                lock: {
                    type: "boolean",
                    description: "True to lock, false to unlock (for lock)",
                },
                related_issues: {
                    type: "array",
                    items: { type: "integer" },
                    description: "Related issue numbers (for link)",
                },
                relationship: {
                    type: "string",
                    enum: Object.keys(LINK_TEXT),
                    description: "Relationship type (for link)",
                },
                discord_username: str("Discord username (for search_user)"),
                include_comments: {
                    type: "boolean",
                    description: "Include comments (for get)",
                },
                limit: int("Max results (for search, find_similar)"),
                child_issue_number: int(
                    "Child/sub-issue number (for add_sub_issue, remove_sub_issue)",
                ),
                comment_id: int(
                    "Comment ID (for edit_comment, delete_comment) - get from issue comments",
                ),
            },
            required: ["action"],
        },
        actions: OFFERED,
        run: issueAction,
    };

    const github_overview = {
        name: "github_overview",
        description:
            "Get repo summary in ONE call: issue counts, recent issues, labels, milestones, projects. Use first for context.",
        parameters: {
            type: "object",
            properties: {
                issues_limit: int(
                    "Number of recent issues to include (default 10, max 50)",
                ),
                include_projects: {
                    type: "boolean",
                    description: "Include projects list (default true)",
                },
            },
            required: [],
        },
        run: (args) =>
            repoOverview({
                issuesLimit: clamp(args.issues_limit ?? 10, 1, 50),
                includeProjects: args.include_projects ?? true,
            }),
    };

    const github_custom = {
        name: "github_custom",
        description: `Execute any GitHub API request - REST or GraphQL. Full read access to the entire GitHub API.

Modes (use exactly one):
- graphql_query: Write a raw GraphQL query. Variables $owner, $repo, $limit are auto-injected.
- rest_endpoint: REST API path relative to /repos/{owner}/{repo}/ (e.g. "issues/123/timeline", "actions/runs")
- rest_url: Full GitHub API URL for endpoints outside the repo scope (e.g. "https://api.github.com/users/octocat")
- request: Plain English fallback - fetches issues/PRs/commits/stats by keyword matching

Read-only - mutations are blocked.
Use web_search_exa or web_fetch_exa to look up GitHub API docs if unsure about query structure.`,
        parameters: {
            type: "object",
            properties: {
                graphql_query: str(
                    "Raw GraphQL query. Variables $owner: String!, $repo: String!, $limit: Int! are auto-provided.",
                ),
                rest_endpoint: str(
                    "REST path relative to /repos/{owner}/{repo}/ (e.g. 'actions/runs', 'issues/123/comments')",
                ),
                rest_url: str(
                    "Full GitHub API URL for non-repo endpoints (e.g. 'https://api.github.com/users/octocat')",
                ),
                request: str(
                    "Plain English fallback - describe what data you need",
                ),
                author: str(
                    "GitHub author login for issue/PR retrieval in request mode; use this field rather than only mentioning an author in request text.",
                ),
                page: int(
                    "REST page number (default 1); limit sets the page size.",
                    { minimum: 1, maximum: 10 },
                ),
                include_body: {
                    type: "boolean",
                    description:
                        "Include full body text in results (for request mode)",
                },
                limit: int("Max items (default 50, max 100)"),
            },
            required: [],
        },
        run: customRequest,
    };

    return [github_issue, github_overview, github_custom];
}
