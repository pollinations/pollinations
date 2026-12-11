// github_pr: pull-request reads, the AI review, comments, and the admin
// mutations. Ported 1:1 from the old Python Polli (pull_requests.py,
// pr_review.py, tool_filters.py). The asker's role and name come from `ctx`,
// never from the model's arguments; admin actions are hidden from other roles
// by the schema filter in tools.js and refused again here.

import { buildScopedSearchQuery, prCommentFooter } from "./github.js";
import { ROLES } from "./tools.js";

const API = "https://api.github.com";
const GRAPHQL = `${API}/graphql`;
const LOGIN_RE = /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const NO_TOKEN = { error: "GitHub token not configured" };
// tools.js cuts any result over 60,000 characters mid-JSON, so large text
// fields are shortened here, measured as JSON, and flagged `truncated`.
const MAX_TEXT_JSON_CHARS = 40_000;

/** `text` cut so its JSON form fits `budget` characters. */
export function fitText(text, budget = MAX_TEXT_JSON_CHARS) {
    if (JSON.stringify(text).length <= budget)
        return { text, truncated: false };
    let end = Math.min(text.length, budget);
    while (end > 0 && JSON.stringify(text.slice(0, end)).length > budget)
        end = Math.floor(end * 0.9);
    return { text: text.slice(0, end), truncated: true };
}
const FAILED = { error: "GitHub request failed" };

/**
 * A GraphQL caller: `(query, variables, forProjects?)` resolves to `{data}` or
 * `{error, partial?}`. Shared with github-projects.js.
 */
export function graphqlClient({ auth, fetch }) {
    return async (query, variables, forProjects = false) => {
        const token = await auth.token({ forProjects });
        if (!token)
            return forProjects
                ? {
                      error: "ProjectV2 access requires GitHub App with project permissions OR GITHUB_PROJECT_PAT with 'project' scope.",
                  }
                : NO_TOKEN;
        try {
            const response = await fetch(GRAPHQL, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                    ...(/subIssue|parent/.test(query)
                        ? { "GraphQL-Features": "sub_issues" }
                        : {}),
                },
                body: JSON.stringify({ query, variables }),
                signal: AbortSignal.timeout(15_000),
            });
            if (response.status !== 200)
                return { error: `GitHub API error ${response.status}` };
            const body = await response.json();
            if (body.errors)
                return {
                    data: body.data,
                    error: body.errors
                        .map((e) => e.message ?? "GraphQL error")
                        .join("; "),
                    partial: body.data != null,
                };
            return { data: body.data };
        } catch {
            return FAILED;
        }
    };
}

// One search scoper for issues and PRs lives in github.js.
export { buildScopedSearchQuery };

// ---- AI review ------------------------------------------------------------

const SKIP_FILE_PATTERNS = [
    /package-lock\.json$/,
    /yarn\.lock$/,
    /pnpm-lock\.yaml$/,
    /\.min\.js$/,
    /\.min\.css$/,
    /\.map$/,
    /\.(svg|png|jpg|jpeg|gif|ico|woff2?|ttf|eot|pyc)$/,
    /__pycache__|\.egg-info/,
    /node_modules\/|vendor\/|dist\/|build\//,
    /migrations\//,
    /drizzle\/meta\//,
];
const HIGH_PRIORITY = [
    "auth",
    "login",
    "password",
    "secret",
    "token",
    "api",
    "security",
    "crypto",
    "session",
    "credential",
    "key",
    "private",
];
const REVIEW_CONCURRENCY = 8;
// Files smaller than this are batched into one call instead of reviewed alone.
const MIN_HUNK_CHARS_FOR_SOLO_REVIEW = 2500;
const BATCH_CHAR_BUDGET = 6000;

export const COMPLEXITY_MODELS = {
    low: "openai/gpt-6-luna",
    mid: "openai/gpt-6.1-terra",
    high: "openai/gpt-6-sol",
};
const modelFor = (complexity) => {
    if (complexity != null && !(complexity in COMPLEXITY_MODELS))
        throw new Error("complexity must be one of: low, mid, high");
    return COMPLEXITY_MODELS[complexity ?? "high"];
};

const FILE_REVIEW_PROMPT = `You are a code reviewer analyzing one or more changed files from a Pull Request.

DIFF FORMAT: __new hunk__ = new code with line numbers, __old hunk__ = removed code

Review for:
1. **Bugs** - Logic errors, edge cases, null checks
2. **Security** - Injection, XSS, auth issues, secrets in code
3. **Performance** - N+1 queries, memory leaks, inefficient loops

Skip style/formatting nitpicks. Focus on issues that matter. Only comment on lines
actually shown in the diff — do not speculate about code you can't see.

OUTPUT FORMAT:
- If no issues in these files: reply with exactly "LGTM"
- If issues found: list each with a file:line reference and a one-sentence explanation

Be terse — this is one file of a larger review, not the final report.`;

const SYNTHESIS_PROMPT = `You are a senior engineer producing the final review for a Pull Request,
given independent per-file findings gathered by other reviewers.

Review for:
1. **Bugs** - Logic errors, edge cases, null checks
2. **Security** - Injection, XSS, auth issues, secrets in code
3. **Performance** - N+1 queries, memory leaks, inefficient loops

Skip style/formatting nitpicks. Focus on issues that matter.

OUTPUT FORMAT:
- If no major issues: Start with "**LGTM** - No major issues found." then optionally list minor suggestions
- If issues found: List each issue with file:line reference and brief explanation, most severe first

Keep your review concise (200-500 words). Be direct and actionable.`;

const isHighPriority = (filename) =>
    filename
        .toLowerCase()
        .split(/[/._-]/)
        .some((segment) => HIGH_PRIORITY.includes(segment));

function formatHunk(header, newLines, oldLines) {
    const hasAdditions = newLines.some((l) => l.includes("+"));
    if (!hasAdditions && !oldLines.length) return "";
    let out = `\n${header}\n__new hunk__\n${newLines.join("\n")}\n`;
    if (oldLines.length) out += `__old hunk__\n${oldLines.join("\n")}\n`;
    return out;
}

/** A file's patch in PR-Agent style, with new-side line numbers. */
export function formatFileHunks(filename, patch) {
    let out = `\n\n## File: '${filename}'\n`;
    let newLines = [];
    let oldLines = [];
    let lineNum = 0;
    let header = "";
    const flush = () => {
        if (newLines.length || oldLines.length)
            out += formatHunk(header, newLines, oldLines);
        newLines = [];
        oldLines = [];
    };
    for (const line of patch.split("\n")) {
        if (/^(diff --git|index |---|\+\+\+)/.test(line)) continue;
        if (line.startsWith("@@")) {
            flush();
            const match = line.match(/\+(\d+)/);
            lineNum = match ? Number(match[1]) - 1 : 0;
            header = line;
        } else if (line.startsWith("+")) {
            lineNum++;
            newLines.push(`${String(lineNum).padStart(4)} ${line}`);
        } else if (line.startsWith("-")) {
            oldLines.push(line);
        } else if (line.startsWith(" ") || line === "") {
            lineNum++;
            newLines.push(`${String(lineNum).padStart(4)} ${line}`);
        }
    }
    flush();
    return out;
}

/** Splits a unified diff into reviewable per-file hunks. */
export function splitDiffByFile(diff) {
    const files = [];
    let lines = [];
    let filename = null;
    const flush = () => {
        if (
            filename &&
            lines.length &&
            !SKIP_FILE_PATTERNS.some((p) => p.test(filename))
        ) {
            const formatted = formatFileHunks(filename, lines.join("\n"));
            if (formatted)
                files.push({
                    filename,
                    diff: formatted,
                    highPriority: isHighPriority(filename),
                });
        }
    };
    for (const line of diff.split("\n")) {
        if (line.startsWith("diff --git")) {
            flush();
            lines = [line];
            filename =
                line.match(/^diff --git a\/(.*?) b\/(.*)/)?.[2] ?? "unknown";
        } else lines.push(line);
    }
    flush();
    return files;
}

/** Large and security-sensitive files review alone; small ones are packed. */
export function batchFiles(files) {
    const solo = (f) =>
        f.diff.length >= MIN_HUNK_CHARS_FOR_SOLO_REVIEW || f.highPriority;
    const batches = files.filter(solo).map((f) => [f]);
    let current = [];
    let chars = 0;
    for (const f of files.filter((f) => !solo(f))) {
        if (current.length && chars + f.diff.length > BATCH_CHAR_BUDGET) {
            batches.push(current);
            current = [];
            chars = 0;
        }
        current.push(f);
        chars += f.diff.length;
    }
    if (current.length) batches.push(current);
    return batches;
}

function parseReview(response) {
    let review = response.trim();
    if (review.startsWith("```")) {
        let lines = review.split("\n").slice(1);
        if (lines.length && lines.at(-1).trim() === "```")
            lines = lines.slice(0, -1);
        review = lines.join("\n");
    }
    return review.trim();
}

// Runs `fn` over `items` with at most `limit` in flight; keeps input order.
async function pool(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i]);
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, worker),
    );
    return results;
}

// ---- tool -----------------------------------------------------------------

const READ = [
    "get",
    "list",
    "get_files",
    "get_diff",
    "get_checks",
    "get_commits",
    "get_threads",
    "get_review_comments",
    "get_file_at_ref",
    "get_history",
];
// Exactly the old tool_filters.py ADMIN_ACTIONS["github_pr"].
const ADMIN = [
    "request_review",
    "remove_reviewer",
    "approve",
    "request_changes",
    "merge",
    "update",
    "create",
    "convert_to_draft",
    "ready_for_review",
    "update_branch",
    "inline_comment",
    "suggest",
    "resolve_thread",
    "unresolve_thread",
    "enable_auto_merge",
    "disable_auto_merge",
    "close",
    "reopen",
];
const ACTIONS = {
    ...Object.fromEntries(READ.map((a) => [a, ROLES.member])),
    review: ROLES.member,
    comment: ROLES.member,
    ...Object.fromEntries(ADMIN.map((a) => [a, ROLES.admin])),
};

const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const PARAMETERS = {
    type: "object",
    properties: {
        action: {
            type: "string",
            enum: Object.keys(ACTIONS),
            description: "PR operation to perform.",
        },
        pr_number: int("PR number (for most actions)"),
        author: str("GitHub author login filter for list."),
        query: str(
            "For list: native GitHub qualifiers, e.g. is:merged author:login review:approved. Repository-scoped; no implicit open filter.",
        ),
        cursor: str(
            "Returned next_cursor for native-query list; keep the same query and filters.",
        ),
        edit_index: {
            type: "integer",
            minimum: 0,
            description:
                "Get the full diff for a fetched history entry (0 is most recent).",
        },
        state: {
            type: "string",
            enum: ["open", "closed", "merged", "all"],
            description: "Filter state (for list)",
        },
        limit: int("Max results (for list, default 10)"),
        base: str("Base branch filter (for list, create)"),
        title: str("PR title (for create, update)"),
        body: str(
            "PR body or review comment (for create, update, approve, request_changes)",
        ),
        head: str("Head branch name (for create)"),
        draft: { type: "boolean", description: "Create as draft (for create)" },
        reviewers: {
            type: "array",
            items: { type: "string" },
            description:
                "GitHub usernames (for request_review, remove_reviewer)",
        },
        team_reviewers: {
            type: "array",
            items: { type: "string" },
            description: "Team slugs (for request_review, remove_reviewer)",
        },
        merge_method: {
            type: "string",
            enum: ["merge", "squash", "rebase"],
            description: "Merge method (for merge, enable_auto_merge)",
        },
        commit_title: str("Custom merge commit title (for merge)"),
        commit_message: str("Custom merge commit message (for merge)"),
        comment: str("Comment text (for comment, inline_comment, suggest)"),
        post_review_to_github: {
            type: "boolean",
            description:
                "Post AI review as GitHub comment? (for review action, default false)",
        },
        complexity: {
            type: "string",
            enum: ["low", "mid", "high"],
            description:
                "Review effort: low for simple checks, mid for moderate changes, high for complex/security-sensitive changes.",
        },
        path: str(
            "File path for inline comment/suggestion (e.g., 'src/main.py')",
        ),
        line: int("Line number for inline comment/suggestion"),
        side: {
            type: "string",
            enum: ["LEFT", "RIGHT"],
            description:
                "Diff side: LEFT=deletions, RIGHT=additions (default RIGHT)",
        },
        suggestion: str("Suggested code replacement (for suggest action)"),
        thread_id: str(
            "Review thread ID (for resolve_thread, unresolve_thread)",
        ),
        file_path: str(
            "File path for get_file_at_ref (e.g., '.github/workflows/ci.yml', 'src/main.py')",
        ),
        ref: str(
            "Git ref (branch name, tag, or commit SHA) for get_file_at_ref",
        ),
    },
    required: ["action"],
};

const DESCRIPTION = `Pull Request operations.

Actions:
- get: Get PR details (pr_number)
- get_history: Get edit history - title changes and body edits (pr_number, edit_index=N for full diff of specific edit)
- list: List PRs (state, limit, base, author or native GitHub query)
- get_files/get_diff/get_checks/get_commits: PR details (pr_number)
- get_threads/get_review_comments: Review discussions (pr_number)
- get_file_at_ref: Get file content at branch/commit (file_path, ref)
- review: AI code review analyzing bugs/security/perf (pr_number, post_review_to_github=true to post as GitHub comment)
- comment: Add comment (pr_number, comment)
- inline_comment: Comment on line (pr_number, path, line, comment, side) [admin]
- suggest: Code suggestion (pr_number, path, line, suggestion) [admin]
- request_review/remove_reviewer: Manage reviewers (pr_number, reviewers) [admin]
- approve: Approve PR (pr_number, body) [admin]
- request_changes: Request changes (pr_number, body) [admin]
- merge: Merge PR (pr_number, merge_method) [admin, confirm]
- close/reopen: (pr_number) [admin, confirm for close]
- create: New PR (title, head, base, body, draft) [admin]
- update: Edit PR (pr_number, title, body) [admin]
- convert_to_draft/ready_for_review: Draft status (pr_number) [admin]
- update_branch: Sync with base (pr_number) [admin]
- resolve_thread/unresolve_thread: Thread status (thread_id) [admin]
- enable_auto_merge/disable_auto_merge: Auto-merge (pr_number, merge_method) [admin]`;

/**
 * @param {{auth: {token(opts?: {forProjects?: boolean}): Promise<string|null>},
 *   fetch: typeof fetch,
 *   ask: (model: string, messages: {role: string, content: string}[],
 *     options?: {temperature: number, max_tokens: number}) => Promise<string>,
 *   config?: {repo?: string}}} deps
 * @returns {import("./tools.js").Tool[]}
 */
export function prTools({ auth, fetch, ask, config = {} }) {
    const repo = config.repo ?? "pollinations/pollinations";
    const [owner, repoName] = repo.split("/");
    const url = (n) => `https://github.com/${repo}/pull/${n}`;
    const notFound = (n) => ({ error: `PR #${n} not found`, not_found: true });
    const gql = graphqlClient({ auth, fetch });
    const login = (user) => user?.login ?? "unknown";

    // REST call. Returns {data} or an {error} result; `special` maps a status
    // to a function of the error body that yields the message.
    async function rest(
        path,
        {
            method = "GET",
            body,
            accept,
            ok = [200],
            text,
            n,
            special = {},
        } = {},
    ) {
        // The write token never leaves this repository, however the path is
        // spelled (a file_path of `../../other/repo/...` included).
        if (!new URL(`${API}${path}`).pathname.startsWith(`/repos/${repo}/`))
            return { error: "Request outside the configured repository" };
        const token = await auth.token();
        if (!token) return NO_TOKEN;
        try {
            const response = await fetch(`${API}${path}`, {
                method,
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: accept ?? "application/vnd.github.v3+json",
                    "X-GitHub-Api-Version": "2022-11-28",
                    ...(body ? { "Content-Type": "application/json" } : {}),
                },
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(60_000),
            });
            if (ok.includes(response.status))
                return {
                    data: text
                        ? await response.text()
                        : await response.json().catch(() => ({})),
                };
            if (response.status === 404 && n != null) return notFound(n);
            if (special[response.status])
                return {
                    error: special[response.status](
                        await response.json().catch(() => ({})),
                    ),
                };
            return { error: `GitHub API error: ${response.status}` };
        } catch {
            return FAILED;
        }
    }
    const vars = (n) => ({ owner, repo: repoName, number: n });

    // ---- reads ----
    async function getPr(n) {
        const r = await gql(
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
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 30) { nodes {
        ... on CheckRun { name status conclusion }
        ... on StatusContext { context state }
      } } } } } }
    }
  }
}`,
            vars(n),
        );
        if (r.error) return { error: r.error };
        const pr = r.data?.repository?.pullRequest;
        if (!pr) return notFound(n);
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
            author: pr.author ? pr.author.login : "unknown",
            created_at: pr.createdAt.slice(0, 10),
            updated_at: pr.updatedAt.slice(0, 10),
            additions: pr.additions,
            deletions: pr.deletions,
            changed_files: pr.changedFiles,
            labels: (pr.labels?.nodes ?? []).map((l) => l.name),
            assignees: (pr.assignees?.nodes ?? []).map((a) => a.login),
            requested_reviewers: (pr.reviewRequests?.nodes ?? [])
                .filter((x) => x.requestedReviewer)
                .map(
                    (x) =>
                        x.requestedReviewer.login ??
                        x.requestedReviewer.name ??
                        "unknown",
                ),
            reviews: (pr.reviews?.nodes ?? []).map((x) => ({
                user: login(x.author),
                state: x.state,
                body: x.body ?? "",
            })),
            checks_state: rollup.state ?? "UNKNOWN",
            node_id: pr.id,
        };
    }

    const listShape = (pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state.toLowerCase(),
        draft: pr.isDraft,
        url: pr.url,
        author: login(pr.author),
        head: pr.headRefName,
        base: pr.baseRefName,
        created_at: pr.createdAt.slice(0, 10),
        updated_at: pr.updatedAt.slice(0, 10),
        labels: (pr.labels?.nodes ?? []).map((l) => l.name),
    });
    const LIST_FIELDS =
        "number title state isDraft url author { login } headRefName baseRefName createdAt updatedAt labels(first: 5) { nodes { name } }";

    async function listPrs({ state, limit = 10, base, author, query, cursor }) {
        if (!(await auth.token())) return NO_TOKEN;
        if (author && !LOGIN_RE.test(author))
            return { error: "author must be a valid GitHub login" };
        if (query != null && !query.trim())
            return { error: "query must not be blank" };
        if (cursor && query == null)
            return { error: "cursor requires query search mode" };
        state = state ?? (query != null ? "all" : "open");
        limit = Math.max(1, Math.min(limit, 100));

        if (author || base || query != null) {
            let native;
            if (query) {
                native = buildScopedSearchQuery(query, {
                    repository: repo,
                    kind: "pr",
                    state,
                    author,
                    base,
                });
                if (typeof native !== "string") return native;
            } else {
                native = [
                    `repo:${repo}`,
                    "is:pr",
                    author && `author:${author}`,
                    state !== "all" && `is:${state}`,
                    base &&
                        `base:"${base.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
                ]
                    .filter(Boolean)
                    .join(" ");
            }
            const r = await gql(
                `query SearchPullRequests($query: String!, $limit: Int!, $after: String) {
  search(query: $query, type: ISSUE, first: $limit, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${LIST_FIELDS} } }
  }
}`,
                { query: native, limit, after: cursor ?? null },
            );
            if (r.error) return { error: r.error, partial: r.partial ?? false };
            const connection = r.data?.search ?? {};
            const nodes = connection.nodes ?? [];
            const more = Boolean(connection.pageInfo?.hasNextPage);
            const prs = nodes.filter(Boolean).map(listShape);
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

        const gqlState = { open: "OPEN", closed: "CLOSED", merged: "MERGED" }[
            state.toLowerCase()
        ];
        const r = await gql(
            `query($owner: String!, $repo: String!, $limit: Int!, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $repo) {
    pullRequests(first: $limit, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
      pageInfo { hasNextPage }
      nodes { ${LIST_FIELDS} }
    }
  }
}`,
            {
                owner,
                repo: repoName,
                limit,
                ...(gqlState ? { states: [gqlState] } : {}),
            },
        );
        if (r.error) return { error: r.error };
        const connection = r.data?.repository?.pullRequests ?? {};
        const nodes = connection.nodes ?? [];
        const prs = nodes.map(listShape);
        return {
            prs,
            count: prs.length,
            matched_total: prs.length,
            fetched: nodes.length,
            source_total: connection.totalCount ?? 0,
            truncated: Boolean(connection.pageInfo?.hasNextPage),
            state,
            base: base ?? null,
            author: author ?? null,
        };
    }

    async function getFiles(n) {
        const r = await rest(`/repos/${repo}/pulls/${n}/files?per_page=100`, {
            n,
        });
        if (r.error) return r;
        let budget = MAX_TEXT_JSON_CHARS;
        // Files whose patch was cut or left out, so the agent can fetch them
        // with get_diff instead of seeing a silently empty patch.
        const cut = [];
        const files = r.data.map((f) => {
            let patch = f.patch || null;
            if (patch) {
                const fit = fitText(patch, budget);
                budget -= JSON.stringify(fit.text).length;
                if (fit.truncated) cut.push(f.filename);
                patch = fit.text || null;
            }
            return {
                filename: f.filename,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
                changes: f.changes,
                patch,
            };
        });
        return {
            pr_number: n,
            files,
            truncated: cut.length > 0,
            ...(cut.length ? { patches_truncated: cut } : {}),
            count: files.length,
            total_additions: files.reduce(
                (s, f) => s + Number(f.additions ?? 0),
                0,
            ),
            total_deletions: files.reduce(
                (s, f) => s + Number(f.deletions ?? 0),
                0,
            ),
        };
    }

    async function getDiff(n) {
        const r = await rest(`/repos/${repo}/pulls/${n}`, {
            n,
            accept: "application/vnd.github.v3.diff",
            text: true,
        });
        return r.error ? r : { pr_number: n, diff: r.data };
    }

    async function getChecks(n) {
        const r = await gql(
            `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 50) { nodes {
        ... on CheckRun { __typename name status conclusion detailsUrl }
        ... on StatusContext { __typename context state targetUrl }
      } } } } } }
    }
  }
}`,
            vars(n),
        );
        if (r.error) return { error: r.error };
        const pr = r.data?.repository?.pullRequest;
        if (!pr) return notFound(n);
        const commit = pr.commits?.nodes?.[0]?.commit;
        if (!commit)
            return { pr_number: n, checks: [], overall_state: "UNKNOWN" };
        const sha = (commit.oid ?? "").slice(0, 7);
        const rollup = commit.statusCheckRollup;
        if (!rollup)
            return {
                pr_number: n,
                sha,
                checks: [],
                overall_state: "NO_CHECKS",
            };
        const checks = [];
        for (const c of rollup.contexts?.nodes ?? []) {
            if (c.__typename === "CheckRun")
                checks.push({
                    name: c.name,
                    status: c.status,
                    conclusion: c.conclusion,
                    url: c.detailsUrl,
                });
            else if (c.__typename === "StatusContext")
                checks.push({
                    name: c.context,
                    state: c.state,
                    url: c.targetUrl,
                });
        }
        return {
            pr_number: n,
            sha,
            overall_state: rollup.state ?? "UNKNOWN",
            checks,
            count: checks.length,
        };
    }

    async function getCommits(n) {
        const r = await rest(`/repos/${repo}/pulls/${n}/commits?per_page=100`, {
            n,
        });
        if (r.error) return r;
        const commits = r.data.map((c) => ({
            sha: c.sha.slice(0, 7),
            full_sha: c.sha,
            message: c.commit.message.split("\n")[0].slice(0, 100),
            author: c.commit.author.name,
            date: c.commit.author.date.slice(0, 10),
            url: c.html_url,
        }));
        return { pr_number: n, commits, count: commits.length };
    }

    async function getThreads(n) {
        const r = await gql(
            `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) { nodes {
        id isResolved isOutdated path line
        comments(first: 5) { nodes { body author { login } createdAt } }
      } }
    }
  }
}`,
            vars(n),
        );
        if (r.error) return { error: r.error };
        const pr = r.data?.repository?.pullRequest;
        if (!pr) return notFound(n);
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
                author: comments[0]?.author
                    ? comments[0].author.login
                    : "unknown",
            };
        });
        const resolved = threads.filter((t) => t.resolved).length;
        return {
            pr_number: n,
            threads,
            total: threads.length,
            resolved,
            unresolved: threads.length - resolved,
        };
    }

    async function getReviewComments(n) {
        const r = await rest(
            `/repos/${repo}/pulls/${n}/comments?per_page=100`,
            { n },
        );
        if (r.error) return r;
        const comments = r.data.map((c) => ({
            id: c.id,
            path: c.path,
            line: c.line || c.original_line || null,
            body: c.body,
            author: c.user ? c.user.login : "unknown",
            created_at: c.created_at.slice(0, 10),
            in_reply_to_id: c.in_reply_to_id ?? null,
            url: c.html_url,
        }));
        return { pr_number: n, comments, count: comments.length };
    }

    async function getFileAtRef(path, ref) {
        const encoded = path.split("/").map(encodeURIComponent).join("/");
        const r = await rest(
            `/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
            {
                special: {
                    404: () => `File '${path}' not found at ref '${ref}'`,
                },
            },
        );
        if (r.error)
            return r.error.startsWith("File '")
                ? { error: r.error, not_found: true }
                : r;
        const data = r.data;
        let content = "";
        if (data.encoding === "base64" && data.content) {
            try {
                content = new TextDecoder("utf-8", { fatal: true }).decode(
                    Buffer.from(data.content, "base64"),
                );
            } catch {
                content = "[Binary file or decoding error]";
            }
        }
        const fit = fitText(content);
        return {
            path,
            ref,
            content: fit.text,
            truncated: fit.truncated,
            size: data.size ?? 0,
            sha: (data.sha ?? "").slice(0, 7),
            url: data.html_url ?? "",
        };
    }

    async function getHistory(n, limit, editIndex) {
        if (editIndex != null && editIndex < 0)
            return { error: "edit_index must be zero or greater" };
        const r = await gql(
            `query GetEditHistory($owner: String!, $repo: String!, $number: Int!, $limit: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number title createdAt author { login }
      userContentEdits(first: $limit) { totalCount nodes { editedAt editor { login } diff } }
      timelineItems(first: 50, itemTypes: [RENAMED_TITLE_EVENT]) { nodes {
        ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle }
      } }
    }
  }
}`,
            { ...vars(n), limit: Math.min(limit || 10, 100) },
        );
        if (r.error) return { error: r.error };
        const data = r.data?.repository?.pullRequest;
        if (!data) return { error: `PR #${n} not found` };
        const titleChanges = (data.timelineItems?.nodes ?? [])
            .filter(Boolean)
            .map((e) => ({
                date: e.createdAt.slice(0, 16).replace("T", " "),
                by: e.actor ? e.actor.login : "ghost",
                from: e.previousTitle,
                to: e.currentTitle,
            }));
        const edits = data.userContentEdits ?? {};
        const nodes = edits.nodes ?? [];
        if (editIndex != null && editIndex >= nodes.length)
            return {
                error: `edit_index ${editIndex} is outside the ${nodes.length} fetched edit(s)`,
            };
        const bodyEdits = [];
        nodes.forEach((edit, i) => {
            if (!edit) return;
            const diff = edit.diff ?? "(no diff available)";
            bodyEdits.push({
                index: i,
                date: edit.editedAt.slice(0, 16).replace("T", " "),
                by: edit.editor ? edit.editor.login : "ghost",
                diff:
                    editIndex === i || diff.length <= 500
                        ? diff
                        : `${diff.slice(0, 500)}...`,
                truncated: editIndex !== i && diff.length > 500,
            });
        });
        return {
            number: data.number,
            current_title: data.title,
            type: "PR",
            author: data.author ? data.author.login : "ghost",
            created: data.createdAt.slice(0, 10),
            title_changes: titleChanges,
            title_change_count: titleChanges.length,
            body_edits: bodyEdits,
            body_edit_count: edits.totalCount ?? 0,
            has_edits: titleChanges.length > 0 || bodyEdits.length > 0,
        };
    }

    // ---- writes ----
    const reviewerPayload = (reviewers, teams) => ({
        ...(reviewers?.length ? { reviewers } : {}),
        ...(teams?.length ? { team_reviewers: teams } : {}),
    });

    async function requestReviewers(n, reviewers, teams) {
        if (!reviewers?.length && !teams?.length)
            return { error: "At least one reviewer or team_reviewer required" };
        const r = await rest(`/repos/${repo}/pulls/${n}/requested_reviewers`, {
            method: "POST",
            body: reviewerPayload(reviewers, teams),
            ok: [200, 201],
            n,
            special: {
                422: (d) =>
                    `Cannot request reviewer: ${d.message ?? "validation failed"}`,
            },
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  reviewers_requested: reviewers ?? [],
                  teams_requested: teams ?? [],
                  pr_url: url(n),
              };
    }

    async function removeReviewer(n, reviewers, teams) {
        if (!reviewers?.length && !teams?.length)
            return { error: "At least one reviewer or team_reviewer required" };
        const r = await rest(`/repos/${repo}/pulls/${n}/requested_reviewers`, {
            method: "DELETE",
            body: reviewerPayload(reviewers, teams),
            n,
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  reviewers_removed: reviewers ?? [],
                  teams_removed: teams ?? [],
                  pr_url: url(n),
              };
    }

    async function createReview(n, event, body) {
        if (event === "REQUEST_CHANGES" && !body)
            return { error: "Body is required when requesting changes" };
        const r = await rest(`/repos/${repo}/pulls/${n}/reviews`, {
            method: "POST",
            body: { event, ...(body ? { body } : {}) },
            n,
            special: {
                422: (d) =>
                    `Review failed: ${d.message ?? "validation failed"}`,
            },
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  review_id: r.data.id,
                  event,
                  pr_url: url(n),
              };
    }

    async function mergePr(n, commitTitle, commitMessage, method = "merge") {
        if (!["merge", "squash", "rebase"].includes(method))
            return {
                error: "Invalid merge_method. Must be one of: ['merge', 'squash', 'rebase']",
            };
        const r = await rest(`/repos/${repo}/pulls/${n}/merge`, {
            method: "PUT",
            body: {
                merge_method: method,
                ...(commitTitle ? { commit_title: commitTitle } : {}),
                ...(commitMessage ? { commit_message: commitMessage } : {}),
            },
            n,
            special: {
                405: () =>
                    "PR cannot be merged (not mergeable or already merged)",
                409: (d) => `Merge conflict: ${d.message ?? "conflict"}`,
            },
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  merged: true,
                  sha: r.data.sha,
                  message: r.data.message,
                  pr_url: url(n),
              };
    }

    async function updatePr(n, { title, body, state, base }) {
        if (![title, body, state, base].some(Boolean))
            return { error: "At least one field required" };
        const payload = {
            ...(title ? { title } : {}),
            ...(body ? { body } : {}),
            ...(state === "open" || state === "closed" ? { state } : {}),
            ...(base ? { base } : {}),
        };
        const r = await rest(`/repos/${repo}/pulls/${n}`, {
            method: "PATCH",
            body: payload,
            n,
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  updated: Object.keys(payload),
                  pr_url: url(n),
              };
    }

    async function createPr({ title, body, head, base, draft }) {
        const r = await rest(`/repos/${repo}/pulls`, {
            method: "POST",
            body: { title, body, head, base, draft },
            ok: [201],
            special: {
                422: (d) =>
                    `Cannot create PR: ${d.message ?? "validation failed"}`,
            },
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: r.data.number,
                  pr_url: r.data.html_url,
                  state: draft ? "draft" : "open",
              };
    }

    async function setDraft(n, draft) {
        const pr = await getPr(n);
        if (pr.error) return pr;
        if (pr.draft === draft)
            return {
                success: true,
                pr_number: n,
                message: draft
                    ? "PR is already a draft"
                    : "PR is already ready for review",
            };
        const mutation = draft
            ? "mutation($pullRequestId: ID!) { convertPullRequestToDraft(input: {pullRequestId: $pullRequestId}) { pullRequest { number isDraft } } }"
            : "mutation($pullRequestId: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $pullRequestId}) { pullRequest { number isDraft } } }";
        const r = await gql(mutation, { pullRequestId: pr.node_id });
        return r.error
            ? { error: r.error }
            : { success: true, pr_number: n, is_draft: draft, pr_url: url(n) };
    }

    async function updateBranch(n) {
        const r = await rest(`/repos/${repo}/pulls/${n}/update-branch`, {
            method: "PUT",
            ok: [202],
            n,
            special: {
                422: () =>
                    "Branch cannot be updated (no updates available or conflict)",
            },
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  message: "Branch updated",
                  pr_url: url(n),
              };
    }

    async function addComment(n, body, author) {
        const r = await rest(`/repos/${repo}/issues/${n}/comments`, {
            method: "POST",
            body: {
                body: `${body}${prCommentFooter(author)}`,
            },
            ok: [201],
            n,
        });
        return r.error ? r : { success: true, pr_number: n, pr_url: url(n) };
    }

    async function addInlineComment(n, body, path, line, side, author) {
        const pr = await getPr(n);
        if (pr.error) return pr;
        // The full head SHA is the last commit of the PR.
        const commits = await getCommits(n);
        const commitId = commits.commits?.length
            ? commits.commits.at(-1).full_sha
            : pr.head.sha;
        const r = await rest(`/repos/${repo}/pulls/${n}/comments`, {
            method: "POST",
            body: {
                body: `${body}\n\n---\n*via Discord (\`${author}\`)*`,
                path,
                line,
                side,
                commit_id: commitId,
            },
            ok: [201],
            n,
            special: {
                422: (d) =>
                    `Invalid comment position: ${d.message ?? "validation failed"}`,
            },
        });
        return r.error
            ? r
            : {
                  success: true,
                  pr_number: n,
                  comment_id: r.data.id,
                  path,
                  line,
                  pr_url: url(n),
              };
    }

    const addSuggestion = (n, path, line, suggestion, message, side, author) =>
        addInlineComment(
            n,
            `${message ? `${message}\n\n` : ""}\`\`\`suggestion\n${suggestion}\n\`\`\`\n\n---\n*Suggested via Discord (\`${author}\`)*`,
            path,
            line,
            side,
            author,
        );

    async function threadMutation(threadId, name, resolved) {
        const r = await gql(
            `mutation($threadId: ID!) { ${name}(input: {threadId: $threadId}) { thread { id isResolved } } }`,
            { threadId },
        );
        return r.error
            ? { error: r.error }
            : { success: true, thread_id: threadId, resolved };
    }

    async function enableAutoMerge(n, method) {
        const pr = await getPr(n);
        if (pr.error) return pr;
        const mergeMethod =
            { merge: "MERGE", squash: "SQUASH", rebase: "REBASE" }[
                method.toLowerCase()
            ] ?? method.toUpperCase();
        const r = await gql(
            "mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, mergeMethod: $mergeMethod}) { pullRequest { number autoMergeRequest { enabledAt } } } }",
            { pullRequestId: pr.node_id, mergeMethod },
        );
        return r.error
            ? { error: r.error }
            : {
                  success: true,
                  pr_number: n,
                  auto_merge: true,
                  merge_method: mergeMethod,
                  pr_url: url(n),
              };
    }

    async function disableAutoMerge(n) {
        const pr = await getPr(n);
        if (pr.error) return pr;
        const r = await gql(
            "mutation($pullRequestId: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId}) { pullRequest { number } } }",
            { pullRequestId: pr.node_id },
        );
        return r.error
            ? { error: r.error }
            : {
                  success: true,
                  pr_number: n,
                  auto_merge: false,
                  pr_url: url(n),
              };
    }

    // ---- AI review ----
    async function reviewBatches(files, model) {
        return pool(batchFiles(files), REVIEW_CONCURRENCY, async (batch) => {
            const base = {
                filenames: batch.map((f) => f.filename),
                highPriority: batch.some((f) => f.highPriority),
            };
            let response;
            try {
                response = await ask(
                    model,
                    [
                        { role: "system", content: FILE_REVIEW_PROMPT },
                        {
                            role: "user",
                            content: batch.map((f) => f.diff).join(""),
                        },
                    ],
                    { temperature: 0.2, max_tokens: 4096 },
                );
            } catch (error) {
                return {
                    ...base,
                    findings: "",
                    error:
                        error?.name === "TimeoutError"
                            ? "review_timeout"
                            : "review_request_failed",
                };
            }
            if (!response)
                return {
                    ...base,
                    findings: "",
                    error: "empty_review_response",
                };
            return { ...base, findings: parseReview(response) };
        });
    }

    async function synthesize(pr, reviewed, errored, model) {
        const clean = reviewed.filter(
            (f) => !f.findings.toUpperCase().startsWith("LGTM"),
        );
        if (!clean.length) {
            let summary =
                "**LGTM** - No major issues found across reviewed files.";
            if (errored.length)
                summary += `\n\n_Note: ${errored.length} review batch(es) did not complete._`;
            return summary;
        }
        const blob = clean
            .map(
                (f) =>
                    `### ${f.filenames.join(", ")}${f.highPriority ? " [security-sensitive]" : ""}\n${f.findings}`,
            )
            .join("\n\n");
        const response = await ask(
            model,
            [
                { role: "system", content: SYNTHESIS_PROMPT },
                {
                    role: "user",
                    content: `**PR #${pr.number}:** ${pr.title}

**Author:** ${pr.author}
**Changes:** +${pr.additions} -${pr.deletions} across ${pr.changed_files} files

**Per-file findings from independent reviews:**
${blob}

Merge these into ONE review. Deduplicate overlapping points, drop anything trivial/stylistic,
order by severity (bugs/security first), keep file:line references. Security-sensitive files
should be called out first if they have any findings.`,
                },
            ],
            { temperature: 0.3, max_tokens: 1200 },
        );
        if (!response) return null;
        let review = parseReview(response);
        if (errored.length)
            review += `\n\n_Note: ${errored.length} file(s)/batch(es) could not be reviewed due to an error._`;
        return review;
    }

    async function reviewPr(n, post, author, complexity) {
        const model = modelFor(complexity);
        const pr = await getPr(n);
        if (pr.error) return pr;
        const diffResult = await getDiff(n);
        if (diffResult.error) return diffResult;
        if (!diffResult.diff) return { error: "No diff available for this PR" };
        const files = splitDiffByFile(diffResult.diff);
        if (!files.length)
            return { error: "No reviewable code files in this PR" };

        let findings;
        try {
            findings = await reviewBatches(files, model);
        } catch {
            return {
                error: "Failed to generate review",
                error_category: "review_execution_failed",
            };
        }
        const successful = findings.filter((f) => !f.error);
        const reviewed = successful.filter((f) => f.findings);
        const errored = findings.filter((f) => f.error);
        if (!successful.length)
            return {
                error: "No files were successfully reviewed",
                error_category: "all_file_reviews_failed",
                files_requested: files.length,
                files_successfully_reviewed: 0,
                successful_batches: 0,
                failed_batches: errored.length,
            };

        let review;
        try {
            review = await synthesize(pr, reviewed, errored, model);
        } catch {
            return {
                error: "Failed to synthesize review",
                error_category: "synthesis_failed",
            };
        }
        if (!review) return { error: "Failed to generate review" };

        const result = {
            success: true,
            pr_number: n,
            pr_title: pr.title,
            pr_url: pr.url,
            review,
            files_requested: files.length,
            files_successfully_reviewed: successful.reduce(
                (s, f) => s + f.filenames.length,
                0,
            ),
            successful_batches: successful.length,
            failed_batches: errored.length,
            file_review_errors: errored.map((f) => f.error),
            posted_to_github: false,
        };
        if (post) {
            const posted = await addComment(
                n,
                `## AI Code Review\n\n${review}\n\n---\n*Requested by \`${author}\` via Discord*`,
                author,
            );
            if (posted.success) result.posted_to_github = true;
        }
        return result;
    }

    // ---- dispatch ----
    const needPr = (fn) => (a, ctx) =>
        a.pr_number ? fn(a, ctx) : { error: "pr_number required" };
    const handlers = {
        get: needPr((a) => getPr(a.pr_number)),
        list: (a) => listPrs({ ...a, limit: a.limit ?? 10 }),
        get_history: (a) =>
            a.pr_number
                ? getHistory(a.pr_number, a.limit ?? 10, a.edit_index)
                : { error: "pr_number required for 'get_history' action" },
        get_files: needPr((a) => getFiles(a.pr_number)),
        get_diff: needPr(async (a) => {
            const r = await getDiff(a.pr_number);
            if (r.error) return r;
            const fit = fitText(r.diff ?? "");
            return {
                ...r,
                diff: fit.text,
                truncated: fit.truncated,
                ...(fit.truncated ? { total_chars: r.diff.length } : {}),
            };
        }),
        get_checks: needPr((a) => getChecks(a.pr_number)),
        get_commits: needPr((a) => getCommits(a.pr_number)),
        get_threads: needPr((a) => getThreads(a.pr_number)),
        get_review_comments: needPr((a) => getReviewComments(a.pr_number)),
        get_file_at_ref: (a) =>
            a.file_path
                ? getFileAtRef(a.file_path, a.ref ?? "main")
                : {
                      error: "file_path required (e.g., file_path='.github/workflows/ci.yml', ref='main' or branch name)",
                  },
        review: needPr((a, ctx) =>
            reviewPr(
                a.pr_number,
                a.post_review_to_github ?? false,
                ctx.author,
                a.complexity,
            ),
        ),
        request_review: needPr((a) =>
            a.reviewers?.length || a.team_reviewers?.length
                ? requestReviewers(a.pr_number, a.reviewers, a.team_reviewers)
                : { error: "reviewers or team_reviewers required" },
        ),
        remove_reviewer: needPr((a) =>
            a.reviewers?.length || a.team_reviewers?.length
                ? removeReviewer(a.pr_number, a.reviewers, a.team_reviewers)
                : { error: "reviewers or team_reviewers required" },
        ),
        approve: needPr((a) => createReview(a.pr_number, "APPROVE", a.body)),
        request_changes: (a) =>
            a.pr_number && a.body
                ? createReview(a.pr_number, "REQUEST_CHANGES", a.body)
                : { error: "pr_number and body required" },
        merge: needPr((a) =>
            mergePr(
                a.pr_number,
                a.commit_title,
                a.commit_message,
                a.merge_method ?? "merge",
            ),
        ),
        update: needPr((a) => updatePr(a.pr_number, a)),
        close: needPr((a) => updatePr(a.pr_number, { state: "closed" })),
        reopen: needPr((a) => updatePr(a.pr_number, { state: "open" })),
        create: (a) =>
            a.title && a.head
                ? createPr({
                      title: a.title,
                      body: a.body ?? "",
                      head: a.head,
                      base: a.base || "main",
                      draft: a.draft ?? false,
                  })
                : { error: "title and head (branch) required" },
        convert_to_draft: needPr((a) => setDraft(a.pr_number, true)),
        ready_for_review: needPr((a) => setDraft(a.pr_number, false)),
        update_branch: needPr((a) => updateBranch(a.pr_number)),
        comment: (a, ctx) =>
            a.pr_number && a.comment
                ? addComment(a.pr_number, a.comment, ctx.author)
                : { error: "pr_number and comment required" },
        inline_comment: (a, ctx) =>
            a.pr_number && a.path && a.line && a.comment
                ? addInlineComment(
                      a.pr_number,
                      a.comment,
                      a.path,
                      a.line,
                      a.side ?? "RIGHT",
                      ctx.author,
                  )
                : { error: "pr_number, path, line, and comment required" },
        suggest: (a, ctx) =>
            a.pr_number && a.path && a.line && a.suggestion
                ? addSuggestion(
                      a.pr_number,
                      a.path,
                      a.line,
                      a.suggestion,
                      a.comment ?? "",
                      a.side ?? "RIGHT",
                      ctx.author,
                  )
                : { error: "pr_number, path, line, and suggestion required" },
        resolve_thread: (a) =>
            a.thread_id
                ? threadMutation(a.thread_id, "resolveReviewThread", true)
                : { error: "thread_id required" },
        unresolve_thread: (a) =>
            a.thread_id
                ? threadMutation(a.thread_id, "unresolveReviewThread", false)
                : { error: "thread_id required" },
        enable_auto_merge: needPr((a) =>
            enableAutoMerge(a.pr_number, a.merge_method ?? "merge"),
        ),
        disable_auto_merge: needPr((a) => disableAutoMerge(a.pr_number)),
    };

    return [
        {
            name: "github_pr",
            description: DESCRIPTION,
            parameters: PARAMETERS,
            actions: ACTIONS,
            async run(args, ctx) {
                const action = String(args.action ?? "").toLowerCase();
                const handler = handlers[action];
                if (!handler)
                    return {
                        error: `Unknown action: ${action}`,
                        valid_actions: Object.keys(handlers),
                    };
                if (ADMIN.includes(action) && ctx.role < ROLES.admin)
                    return {
                        error: `The '${action}' action requires admin permissions. Ask a team member with admin access!`,
                    };
                if (
                    args.pr_number != null &&
                    !(
                        Number.isSafeInteger(args.pr_number) &&
                        args.pr_number > 0
                    )
                )
                    return { error: "pr_number must be a positive integer" };
                // Who is asking comes from the gateway event, never from arguments.
                return handler(args, {
                    author: ctx.userName ?? "Discord User",
                });
            },
        },
    ];
}
