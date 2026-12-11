import assert from "node:assert/strict";
import test from "node:test";
import {
    batchFiles,
    buildScopedSearchQuery,
    prTools,
    splitDiffByFile,
} from "./github-pr.js";
import { execute, offered, ROLES } from "./tools.js";

const ADMIN_ACTIONS = [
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

const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status });

// A fake fetch: `routes(url, init, body)` returns a Response or a JSON body.
function fakeFetch(routes) {
    const calls = [];
    const fn = async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        calls.push({ url, init, body });
        const out = await routes(url, init, body);
        return out instanceof Response ? out : json(out);
    };
    fn.calls = calls;
    return fn;
}
const auth = { token: async () => "t" };
const noAuth = { token: async () => null };

function setup({
    routes = () => ({}),
    ask = async () => "LGTM",
    authImpl = auth,
} = {}) {
    const fetch = fakeFetch(routes);
    const [tool] = prTools({ auth: authImpl, fetch, ask });
    const call = (args, role = ROLES.admin) =>
        tool.run(args, { role, userName: "alice" });
    return { fetch, tool, call };
}

const prNode = {
    id: "PR_node",
    number: 5,
    title: "T",
    body: null,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    url: "https://x/5",
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-03T00:00:00Z",
    additions: 3,
    deletions: 1,
    changedFiles: 2,
    headRefName: "feat",
    headRefOid: "abcdef1234567",
    baseRefName: "main",
    author: { login: "bob" },
    labels: { nodes: [{ name: "x" }] },
    assignees: { nodes: [] },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    commits: {
        nodes: [
            { commit: { oid: "abc", statusCheckRollup: { state: "SUCCESS" } } },
        ],
    },
};
const gqlPr = (pr = prNode) => ({ data: { repository: { pullRequest: pr } } });

test("schema: members get reads, review and comment; admin actions only for admins", () => {
    const [tool] = prTools({
        auth,
        fetch: fakeFetch(() => ({})),
        ask: async () => "",
    });
    const enumFor = (role) =>
        offered([tool], role)[0].parameters.properties.action.enum;
    const member = enumFor(ROLES.member);
    assert.ok(
        member.includes("review") &&
            member.includes("comment") &&
            member.includes("get_history"),
    );
    for (const a of ADMIN_ACTIONS) assert.ok(!member.includes(a), a);
    assert.ok(!enumFor(ROLES.collaborator).includes("merge"));
    const admin = enumFor(ROLES.admin);
    for (const a of ADMIN_ACTIONS) assert.ok(admin.includes(a), a);
});

test("every admin action is refused at dispatch for a non-admin, with no request made", async () => {
    const { fetch, tool } = setup();
    for (const action of ADMIN_ACTIONS) {
        const out = JSON.parse(
            await execute(
                [tool],
                {
                    name: "github_pr",
                    arguments: JSON.stringify({ action, pr_number: 1 }),
                },
                { role: ROLES.collaborator },
            ),
        );
        assert.match(out.error, /not available/, action);
    }
    // The handler re-checks even when dispatch is bypassed.
    for (const action of ADMIN_ACTIONS) {
        const out = await tool.run(
            { action, pr_number: 1 },
            { role: ROLES.member },
        );
        assert.match(out.error, /requires admin permissions/, action);
    }
    assert.equal(fetch.calls.length, 0);
});

test("missing token reports GitHub token not configured", async () => {
    const { call } = setup({ authImpl: noAuth });
    assert.deepEqual(await call({ action: "get", pr_number: 1 }), {
        error: "GitHub token not configured",
    });
    assert.deepEqual(await call({ action: "get_files", pr_number: 1 }), {
        error: "GitHub token not configured",
    });
});

test("get formats the PR and 404 is not_found", async () => {
    let pr = prNode;
    const { call } = setup({ routes: () => gqlPr(pr) });
    const out = await call({ action: "get", pr_number: 5 });
    assert.equal(out.head.sha, "abcdef1");
    assert.equal(out.created_at, "2026-01-02");
    assert.equal(out.checks_state, "SUCCESS");
    assert.equal(out.body, "");
    pr = null;
    assert.deepEqual(await call({ action: "get", pr_number: 5 }), {
        error: "PR #5 not found",
        not_found: true,
    });
    assert.deepEqual(await call({ action: "get" }), {
        error: "pr_number required",
    });
});

test("list by author and base uses server-side search, rejects login injection", async () => {
    const node = { ...prNode, labels: { nodes: [] } };
    const { fetch, call } = setup({
        routes: () => ({
            data: {
                search: {
                    issueCount: 2,
                    pageInfo: { hasNextPage: true, endCursor: "c1" },
                    nodes: [node],
                },
            },
        }),
    });
    const out = await call({
        action: "list",
        author: "target",
        base: "release/next",
        state: "open",
        limit: 1,
    });
    assert.equal(out.matched_total, 2);
    assert.equal(out.truncated, true);
    assert.equal(out.next_cursor, "c1");
    const q = fetch.calls[0].body.variables.query;
    assert.equal(
        q,
        'repo:pollinations/pollinations is:pr author:target is:open base:"release/next"',
    );
    assert.deepEqual(
        await call({ action: "list", author: "target is:closed" }),
        {
            error: "author must be a valid GitHub login",
        },
    );
    assert.deepEqual(await call({ action: "list", cursor: "x" }), {
        error: "cursor requires query search mode",
    });
    assert.deepEqual(await call({ action: "list", query: "  " }), {
        error: "query must not be blank",
    });
});

test("list without filters queries the repository, newest first, default open", async () => {
    const { fetch, call } = setup({
        routes: () => ({
            data: {
                repository: {
                    pullRequests: {
                        totalCount: 9,
                        pageInfo: { hasNextPage: true },
                        nodes: [{ ...prNode, labels: { nodes: [] } }],
                    },
                },
            },
        }),
    });
    const out = await call({ action: "list" });
    assert.deepEqual(fetch.calls[0].body.variables.states, ["OPEN"]);
    assert.equal(out.source_total, 9);
    assert.equal(out.truncated, true);
});

test("native query is pinned to repo and kind; conflicts are rejected", () => {
    const opts = { repository: "pollinations/pollinations", kind: "pr" };
    assert.equal(
        buildScopedSearchQuery("is:merged review:approved", {
            ...opts,
            state: "merged",
        }),
        "repo:pollinations/pollinations is:pr (is:merged review:approved)",
    );
    assert.match(
        buildScopedSearchQuery("repo:other/x bug", opts).error,
        /repo qualifier/,
    );
    assert.match(
        buildScopedSearchQuery(
            "(repo:pollinations/pollinations OR repo:o/x)",
            opts,
        ).error,
        /repo qualifier/,
    );
    assert.match(
        buildScopedSearchQuery("is:issue", opts).error,
        /must target prs/,
    );
    assert.match(
        buildScopedSearchQuery("is:closed", { ...opts, state: "open" }).error,
        /state qualifier/,
    );
    assert.match(
        buildScopedSearchQuery("author:a", { ...opts, author: "b" }).error,
        /author qualifier/,
    );
});

test("get_diff asks for the diff media type; get_file_at_ref decodes content", async () => {
    const { fetch, call } = setup({
        routes: (url) =>
            url.includes("/contents/")
                ? {
                      encoding: "base64",
                      content: Buffer.from("hello").toString("base64"),
                      size: 5,
                      sha: "1234567890",
                      html_url: "u",
                  }
                : new Response("diff --git a/a b/a", { status: 200 }),
    });
    assert.deepEqual(await call({ action: "get_diff", pr_number: 1 }), {
        pr_number: 1,
        diff: "diff --git a/a b/a",
        truncated: false,
    });
    assert.equal(
        fetch.calls[0].init.headers.Accept,
        "application/vnd.github.v3.diff",
    );
    const file = await call({
        action: "get_file_at_ref",
        file_path: "src/a b.js",
        ref: "feat/x",
    });
    assert.equal(file.content, "hello");
    assert.equal(file.sha, "1234567");
    assert.match(fetch.calls[1].url, /contents\/src\/a%20b\.js\?ref=feat%2Fx$/);
    assert.match(
        (await call({ action: "get_file_at_ref" })).error,
        /file_path required/,
    );
});

test("get_file_at_ref reports missing files", async () => {
    const { call } = setup({ routes: () => new Response("", { status: 404 }) });
    assert.deepEqual(
        await call({ action: "get_file_at_ref", file_path: "x", ref: "r" }),
        {
            error: "File 'x' not found at ref 'r'",
            not_found: true,
        },
    );
});

test("get_threads counts resolved and unresolved", async () => {
    const t = (id, isResolved) => ({
        id,
        isResolved,
        isOutdated: false,
        path: "a",
        line: 1,
        comments: { nodes: [{ body: "b", author: { login: "u" } }] },
    });
    const { call } = setup({
        routes: () =>
            gqlPr({
                reviewThreads: {
                    nodes: [t("1", true), t("2", false), t("3", false)],
                },
            }),
    });
    const out = await call({ action: "get_threads", pr_number: 1 });
    assert.equal(out.resolved, 1);
    assert.equal(out.unresolved, 2);
    assert.equal(out.threads[0].first_comment, "b");
});

test("get_checks distinguishes check runs, statuses and no checks", async () => {
    let commit = {
        oid: "abcdef123",
        statusCheckRollup: {
            state: "FAILURE",
            contexts: {
                nodes: [
                    {
                        __typename: "CheckRun",
                        name: "ci",
                        status: "COMPLETED",
                        conclusion: "FAILURE",
                        detailsUrl: "d",
                    },
                    {
                        __typename: "StatusContext",
                        context: "legacy",
                        state: "SUCCESS",
                        targetUrl: "t",
                    },
                ],
            },
        },
    };
    const { call } = setup({
        routes: () => gqlPr({ commits: { nodes: [{ commit }] } }),
    });
    const out = await call({ action: "get_checks", pr_number: 1 });
    assert.equal(out.overall_state, "FAILURE");
    assert.deepEqual(
        out.checks.map((c) => c.name),
        ["ci", "legacy"],
    );
    commit = { oid: "abcdef123", statusCheckRollup: null };
    assert.equal(
        (await call({ action: "get_checks", pr_number: 1 })).overall_state,
        "NO_CHECKS",
    );
});

test("get_history truncates old diffs except the requested one and validates edit_index", async () => {
    const long = "x".repeat(600);
    const { call } = setup({
        routes: () =>
            gqlPr({
                number: 1,
                title: "t",
                createdAt: "2026-01-01T00:00:00Z",
                author: null,
                userContentEdits: {
                    totalCount: 2,
                    nodes: [
                        {
                            editedAt: "2026-01-02T10:11:12Z",
                            editor: { login: "e" },
                            diff: long,
                        },
                        {
                            editedAt: "2026-01-02T10:11:12Z",
                            editor: null,
                            diff: long,
                        },
                    ],
                },
                timelineItems: {
                    nodes: [
                        {
                            createdAt: "2026-01-02T10:11:12Z",
                            actor: null,
                            previousTitle: "a",
                            currentTitle: "b",
                        },
                    ],
                },
            }),
    });
    const all = await call({ action: "get_history", pr_number: 1 });
    assert.equal(all.body_edits[0].diff.length, 503);
    assert.equal(all.body_edits[0].truncated, true);
    assert.equal(all.title_changes[0].by, "ghost");
    const one = await call({
        action: "get_history",
        pr_number: 1,
        edit_index: 1,
    });
    assert.equal(one.body_edits[1].diff.length, 600);
    assert.match(
        (await call({ action: "get_history", pr_number: 1, edit_index: 5 }))
            .error,
        /outside the 2/,
    );
    assert.match(
        (await call({ action: "get_history", pr_number: 1, edit_index: -1 }))
            .error,
        /zero or greater/,
    );
});

test("merge validates method and maps 405 and 409", async () => {
    let status = 405;
    const { call } = setup({ routes: () => json({ message: "boom" }, status) });
    assert.match(
        (await call({ action: "merge", pr_number: 1, merge_method: "fast" }))
            .error,
        /Invalid merge_method/,
    );
    assert.match(
        (await call({ action: "merge", pr_number: 1 })).error,
        /cannot be merged/,
    );
    status = 409;
    assert.equal(
        (await call({ action: "merge", pr_number: 1 })).error,
        "Merge conflict: boom",
    );
});

test("approve and request_changes create reviews; request_changes needs a body", async () => {
    const { fetch, call } = setup({ routes: () => ({ id: 77 }) });
    const out = await call({ action: "approve", pr_number: 2 });
    assert.deepEqual(fetch.calls[0].body, { event: "APPROVE" });
    assert.equal(out.review_id, 77);
    assert.equal(
        (await call({ action: "request_changes", pr_number: 2 })).error,
        "pr_number and body required",
    );
    await call({ action: "request_changes", pr_number: 2, body: "fix" });
    assert.deepEqual(fetch.calls[1].body, {
        event: "REQUEST_CHANGES",
        body: "fix",
    });
});

test("request_review and remove_reviewer need a reviewer and use POST/DELETE", async () => {
    const { fetch, call } = setup();
    assert.equal(
        (await call({ action: "request_review", pr_number: 1 })).error,
        "reviewers or team_reviewers required",
    );
    await call({ action: "request_review", pr_number: 1, reviewers: ["a"] });
    await call({
        action: "remove_reviewer",
        pr_number: 1,
        team_reviewers: ["t"],
    });
    assert.equal(fetch.calls[0].init.method, "POST");
    assert.equal(fetch.calls[1].init.method, "DELETE");
    assert.deepEqual(fetch.calls[1].body, { team_reviewers: ["t"] });
});

test("close, reopen and update patch state; update with nothing is refused", async () => {
    const { fetch, call } = setup();
    await call({ action: "close", pr_number: 1 });
    await call({ action: "reopen", pr_number: 1 });
    assert.deepEqual(
        fetch.calls.map((c) => c.body),
        [{ state: "closed" }, { state: "open" }],
    );
    assert.equal(
        (await call({ action: "update", pr_number: 1 })).error,
        "At least one field required",
    );
    const out = await call({
        action: "update",
        pr_number: 1,
        title: "n",
        state: "bogus",
    });
    assert.deepEqual(out.updated, ["title"]);
});

test("create defaults base to main and surfaces validation errors", async () => {
    let routes = () => json({ number: 9, html_url: "https://x/9" }, 201);
    const { fetch, call } = setup({ routes: (...a) => routes(...a) });
    const out = await call({
        action: "create",
        title: "t",
        head: "h",
        draft: true,
    });
    assert.equal(fetch.calls[0].body.base, "main");
    assert.deepEqual([out.pr_number, out.state], [9, "draft"]);
    assert.equal(
        (await call({ action: "create", title: "t" })).error,
        "title and head (branch) required",
    );
    routes = () => json({ message: "nope" }, 422);
    assert.equal(
        (await call({ action: "create", title: "t", head: "h" })).error,
        "Cannot create PR: nope",
    );
});

test("convert_to_draft is a no-op when already a draft; otherwise mutates with the node id", async () => {
    let draft = true;
    const { fetch, call } = setup({
        routes: (_u, _i, body) =>
            body.query.includes("mutation")
                ? { data: {} }
                : gqlPr({ ...prNode, isDraft: draft }),
    });
    assert.equal(
        (await call({ action: "convert_to_draft", pr_number: 5 })).message,
        "PR is already a draft",
    );
    assert.equal(fetch.calls.length, 1);
    draft = false;
    const out = await call({ action: "convert_to_draft", pr_number: 5 });
    assert.equal(out.is_draft, true);
    assert.equal(fetch.calls.at(-1).body.variables.pullRequestId, "PR_node");
    const ready = await call({ action: "ready_for_review", pr_number: 5 });
    assert.equal(ready.message, "PR is already ready for review");
});

test("comment signs with the asker's name from ctx, not from arguments", async () => {
    const { fetch, call } = setup({ routes: () => json({}, 201) });
    await call(
        {
            action: "comment",
            pr_number: 3,
            comment: "hi",
            reporter: "mallory",
            userName: "mallory",
        },
        ROLES.member,
    );
    assert.match(
        fetch.calls[0].body.body,
        /\*\*From:\*\* `alice` • \*via Discord\*/,
    );
    assert.equal(
        (await call({ action: "comment", pr_number: 3 })).error,
        "pr_number and comment required",
    );
});

test("inline_comment uses the full last commit sha; suggest wraps a suggestion block", async () => {
    const { fetch, call } = setup({
        routes: (url, init) =>
            url.endsWith("/graphql")
                ? gqlPr()
                : url.includes("/commits")
                  ? [
                        {
                            sha: "f".repeat(40),
                            commit: {
                                message: "m",
                                author: {
                                    name: "n",
                                    date: "2026-01-01T00:00:00Z",
                                },
                            },
                            html_url: "u",
                        },
                    ]
                  : json({ id: 4 }, 201),
    });
    const out = await call({
        action: "suggest",
        pr_number: 5,
        path: "a.js",
        line: 3,
        suggestion: "x()",
        comment: "try",
    });
    assert.equal(out.comment_id, 4);
    const post = fetch.calls.at(-1).body;
    assert.equal(post.commit_id, "f".repeat(40));
    assert.equal(post.side, "RIGHT");
    assert.match(post.body, /try\n\n```suggestion\nx\(\)\n```/);
    assert.equal(
        (await call({ action: "inline_comment", pr_number: 5 })).error,
        "pr_number, path, line, and comment required",
    );
});

test("resolve and unresolve thread use the right mutations; auto-merge maps the method", async () => {
    const { fetch, call } = setup({
        routes: (_u, _i, b) =>
            b.query.includes("mutation") ? { data: {} } : gqlPr(),
    });
    assert.equal(
        (await call({ action: "resolve_thread", thread_id: "T" })).resolved,
        true,
    );
    assert.match(fetch.calls[0].body.query, /resolveReviewThread/);
    assert.equal(
        (await call({ action: "unresolve_thread", thread_id: "T" })).resolved,
        false,
    );
    assert.match(fetch.calls[1].body.query, /unresolveReviewThread/);
    assert.equal(
        (
            await call({
                action: "enable_auto_merge",
                pr_number: 5,
                merge_method: "rebase",
            })
        ).merge_method,
        "REBASE",
    );
    assert.equal(
        (await call({ action: "enable_auto_merge", pr_number: 5 }))
            .merge_method,
        "MERGE",
        "old default: a merge commit",
    );
    assert.equal(
        (await call({ action: "disable_auto_merge", pr_number: 5 })).auto_merge,
        false,
    );
});

test("unknown actions list the valid ones", async () => {
    const { call } = setup();
    const out = await call({ action: "nuke" });
    assert.match(out.error, /Unknown action: nuke/);
    assert.ok(out.valid_actions.includes("review"));
});

// ---- review ----

const fileDiff = (name, body = "+x") =>
    `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1,1 +1,2 @@\n ctx\n${body}\n`;

test("diff splitting skips lockfiles and numbers new-side lines", () => {
    const files = splitDiffByFile(
        fileDiff("package-lock.json") +
            fileDiff("src/auth/login.js", "+secret") +
            fileDiff("README.md"),
    );
    assert.deepEqual(
        files.map((f) => f.filename),
        ["src/auth/login.js", "README.md"],
    );
    assert.match(files[0].diff, /__new hunk__\n {3}1 {2}ctx\n {3}2 \+secret/);
    assert.equal(files[0].highPriority, true);
    assert.equal(files[1].highPriority, false);
    // Whole path segments only: a domain-named directory is not "api".
    assert.equal(
        splitDiffByFile(fileDiff("enter.pollinations.ai/x.js"))[0].highPriority,
        false,
    );
});

test("small files are packed together; large and sensitive files review alone", () => {
    const mk = (filename, len, highPriority = false) => ({
        filename,
        diff: "d".repeat(len),
        highPriority,
    });
    const batches = batchFiles([
        mk("a", 100),
        mk("big", 3000),
        mk("b", 100),
        mk("auth", 50, true),
        mk("c", 5950),
    ]);
    assert.deepEqual(
        batches.map((b) => b.map((f) => f.filename)),
        [["big"], ["auth"], ["c"], ["a", "b"]],
    );
    const split = batchFiles([mk("a", 2400), mk("b", 2400), mk("c", 2400)]);
    assert.deepEqual(
        split.map((b) => b.length),
        [2, 1],
    );
});

function reviewSetup({ ask, diff, post = false }) {
    return setup({
        ask,
        routes: (url, init) =>
            url.endsWith("/graphql")
                ? gqlPr()
                : init.method === "POST"
                  ? json({}, 201)
                  : new Response(diff, { status: 200 }),
    });
}

test("review: per-file calls with the complexity model, then one synthesis", async () => {
    const asked = [];
    const ask = async (model, messages, options) => {
        asked.push({ model, messages, options });
        return messages[0].content.includes("final review")
            ? "FINAL"
            : "- a.js:2 bug";
    };
    const { call } = reviewSetup({
        ask,
        diff: fileDiff("a.js") + fileDiff("src/auth.js"),
    });
    const out = await call(
        { action: "review", pr_number: 5, complexity: "low" },
        ROLES.member,
    );
    assert.equal(out.review, "FINAL");
    assert.equal(out.files_requested, 2);
    assert.equal(out.files_successfully_reviewed, 2);
    assert.equal(out.successful_batches, 2);
    assert.deepEqual(
        [...new Set(asked.map((a) => a.model))],
        ["openai/gpt-6-luna"],
    );
    assert.deepEqual(asked[0].options, { temperature: 0.2, max_tokens: 4096 });
    assert.deepEqual(asked.at(-1).options, {
        temperature: 0.3,
        max_tokens: 1200,
    });
    assert.match(asked.at(-1).messages[1].content, /\[security-sensitive\]/);
    assert.equal(out.posted_to_github, false);
    const high = reviewSetup({ ask, diff: fileDiff("a.js") });
    asked.length = 0;
    await high.call({ action: "review", pr_number: 5 });
    assert.equal(asked[0].model, "openai/gpt-6-sol");
    // mid is Terra, as the old Polli mapped it.
    asked.length = 0;
    await reviewSetup({ ask, diff: fileDiff("a.js") }).call({
        action: "review",
        pr_number: 5,
        complexity: "mid",
    });
    assert.equal(asked[0].model, "openai/gpt-6.1-terra");
});

test("review: an all-LGTM review skips synthesis and is not posted unless asked", async () => {
    let calls = 0;
    const { fetch, call } = reviewSetup({
        ask: async () => {
            calls++;
            return "LGTM";
        },
        diff: fileDiff("a.js"),
    });
    const out = await call({ action: "review", pr_number: 5 });
    assert.equal(calls, 1);
    assert.equal(
        out.review,
        "**LGTM** - No major issues found across reviewed files.",
    );
    assert.equal(
        fetch.calls.filter(
            (c) => c.init.method === "POST" && !c.url.endsWith("/graphql"),
        ).length,
        0,
    );
});

test("review: post_review_to_github posts the report as a comment", async () => {
    const { fetch, call } = reviewSetup({
        ask: async () => "LGTM",
        diff: fileDiff("a.js"),
    });
    const out = await call({
        action: "review",
        pr_number: 5,
        post_review_to_github: true,
    });
    assert.equal(out.posted_to_github, true);
    const post = fetch.calls.find((c) => c.url.includes("/issues/5/comments"));
    assert.match(post.body.body, /^## AI Code Review\n\n\*\*LGTM\*\*/);
    assert.match(post.body.body, /Requested by `alice` via Discord/);
});

test("review counts files, not batches, and categorises failures", async () => {
    // Two small files batch into one call that succeeds; a solo file times out.
    const big = fileDiff("big.js", `+${"y".repeat(3000)}`);
    const ask = async (_m, messages) => {
        if (messages[1].content.includes("big.js"))
            throw Object.assign(new Error("t"), { name: "TimeoutError" });
        return "LGTM";
    };
    const { call } = reviewSetup({
        ask,
        diff: fileDiff("a.js") + fileDiff("b.js") + big,
    });
    const out = await call({ action: "review", pr_number: 5 });
    assert.equal(out.files_requested, 3);
    assert.equal(out.files_successfully_reviewed, 2);
    assert.equal(out.successful_batches, 1);
    assert.equal(out.failed_batches, 1);
    assert.deepEqual(out.file_review_errors, ["review_timeout"]);
    assert.match(out.review, /1 review batch\(es\) did not complete/);
    const failing = reviewSetup({
        ask: async () => {
            throw new Error("x");
        },
        diff: fileDiff("a.js"),
    });
    const all = await failing.call({ action: "review", pr_number: 5 });
    assert.equal(all.error_category, "all_file_reviews_failed");
    assert.equal(all.failed_batches, 1);
    const empty = await reviewSetup({
        ask: async () => "",
        diff: fileDiff("a.js"),
    }).call({ action: "review", pr_number: 5 });
    assert.equal(empty.error_category, "all_file_reviews_failed");
});

test("review: no reviewable files and invalid complexity are errors", async () => {
    const { call } = reviewSetup({
        ask: async () => "LGTM",
        diff: fileDiff("package-lock.json"),
    });
    assert.deepEqual(await call({ action: "review", pr_number: 5 }), {
        error: "No reviewable code files in this PR",
    });
    await assert.rejects(
        call({ action: "review", pr_number: 5, complexity: "max" }),
        /low, mid, high/,
    );
});

test("review: concurrency is bounded at 8", async () => {
    let active = 0;
    let peak = 0;
    const ask = async (_m, messages) => {
        if (messages[0].content.includes("final review")) return "FINAL";
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return "- bug";
    };
    const diff = Array.from({ length: 20 }, (_, i) =>
        fileDiff(`src/auth/f${i}.js`),
    ).join("");
    const { call } = reviewSetup({ ask, diff });
    const out = await call({ action: "review", pr_number: 5 });
    assert.equal(out.successful_batches, 20);
    assert.equal(peak, 8);
});

test("a fenced review response is unwrapped", async () => {
    const { call } = reviewSetup({
        ask: async (_m, messages) =>
            messages[0].content.includes("final review")
                ? "```markdown\nFINAL\n```"
                : "- bug",
        diff: fileDiff("a.js"),
    });
    assert.equal(
        (await call({ action: "review", pr_number: 5 })).review,
        "FINAL",
    );
});

test("large diffs, patches and files are cut inside the result with a flag, never mid-JSON", async () => {
    const huge = `diff --git a/a b/a\n${'+"quoted" line\n'.repeat(20_000)}`;
    const { tool } = setup({
        routes: (url) =>
            url.includes("/contents/")
                ? {
                      encoding: "base64",
                      content: Buffer.from(huge).toString("base64"),
                      size: huge.length,
                  }
                : url.includes("/files")
                  ? Array.from({ length: 5 }, (_, i) => ({
                        filename: `f${i}`,
                        status: "modified",
                        additions: 1,
                        deletions: 0,
                        changes: 1,
                        patch: huge,
                    }))
                  : new Response(huge, { status: 200 }),
    });
    for (const [args, field] of [
        [{ action: "get_diff", pr_number: 1 }, (r) => r.diff],
        [
            { action: "get_files", pr_number: 1 },
            (r) => r.files.map((f) => f.patch ?? "").join(""),
        ],
        [{ action: "get_file_at_ref", file_path: "a" }, (r) => r.content],
    ]) {
        const text = await execute(
            [tool],
            { name: "github_pr", arguments: JSON.stringify(args) },
            { role: ROLES.member, userName: "u" },
        );
        assert.ok(text.length < 60_000, `${args.action}: ${text.length}`);
        const result = JSON.parse(text);
        assert.equal(result.truncated, true, args.action);
        assert.ok(huge.startsWith(field(result).slice(0, 1000)), args.action);
        // get_files names every file whose patch was cut or left out.
        if (args.action === "get_files")
            assert.deepEqual(result.patches_truncated, [
                "f0",
                "f1",
                "f2",
                "f3",
                "f4",
            ]);
    }
});
