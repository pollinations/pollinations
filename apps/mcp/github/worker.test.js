import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
    authorNames,
    buildScopedSearchQuery,
    createWorker,
    hasGraphqlWrite,
} from "./worker.js";

const TOKEN = "ro-token";
const pem = (type) =>
    generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type, format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
    });
const KEY = pem("pkcs8");
const APP_ENV = {
    GITHUB_APP_ID: "123",
    GITHUB_INSTALLATION_ID: "456",
    GITHUB_PRIVATE_KEY: KEY.privateKey,
};

// `route` receives { url, method, headers, query, variables } and returns the
// JSON body (or a Response) GitHub would send.
async function connect(t, route, env = APP_ENV, now = Date.now) {
    const calls = [];
    const mints = [];
    const worker = createWorker({
        now,
        fetchImpl: async (url, init) => {
            if (String(url).includes("/access_tokens")) {
                mints.push({ url: String(url), init });
                return Response.json(
                    { token: `${TOKEN}-${mints.length}` },
                    { status: 201 },
                );
            }
            const body = init.body ? JSON.parse(init.body) : {};
            const call = {
                url: String(url),
                method: init.method,
                headers: init.headers,
                query: body.query,
                variables: body.variables,
            };
            calls.push(call);
            const out = await route(call);
            return out instanceof Response ? out : Response.json(out);
        },
    });
    const client = new Client({ name: "github-test", version: "1" });
    await client.connect(
        new StreamableHTTPClientTransport(new URL("https://private.test/"), {
            fetch: (input, init) =>
                worker.fetch(
                    input instanceof Request ? input : new Request(input, init),
                    env,
                ),
        }),
    );
    t.after(() => client.close());
    const call = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        return { ...result, value: JSON.parse(result.content[0].text) };
    };
    return { client, calls, mints, call };
}

const issueNode = (number, body = "", author = "octocat") => ({
    number,
    title: `issue ${number}`,
    body,
    state: "OPEN",
    url: `https://github.com/pollinations/pollinations/issues/${number}`,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    author: { login: author },
    labels: { nodes: [{ name: "bug" }] },
    comments: { totalCount: 2 },
});

test("exposes only read tools, each marked read-only", async (t) => {
    const { client } = await connect(t, () => ({}));
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(
        names,
        [
            "find_similar_issues",
            "get_file_at_ref",
            "get_issue",
            "get_issue_history",
            "get_parent_issue",
            "get_pr",
            "get_pr_checks",
            "get_pr_commits",
            "get_pr_diff",
            "get_pr_files",
            "get_pr_history",
            "get_pr_review_comments",
            "get_pr_threads",
            "get_project",
            "get_project_item",
            "get_repo_overview",
            "get_sub_issues",
            "github_request",
            "list_labels",
            "list_milestones",
            "list_project_items",
            "list_projects",
            "list_prs",
            "search_issues",
            "search_user_issues",
        ].sort(),
    );
    for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
    }
});

test("get_issue queries the allowlisted repo with the read token and moves comments out of the issue", async (t) => {
    const { calls, call } = await connect(t, () => ({
        data: {
            repository: {
                issue: {
                    ...issueNode(7, "body"),
                    assignees: { nodes: [{ login: "ada" }] },
                    comments: {
                        totalCount: 9,
                        nodes: [
                            {
                                author: null,
                                body: "hi",
                                createdAt: "2026-02-03T00:00:00Z",
                            },
                        ],
                    },
                    subIssues: {
                        totalCount: 1,
                        nodes: [
                            {
                                number: 8,
                                title: "child",
                                state: "CLOSED",
                                url: "u",
                            },
                        ],
                    },
                    parent: {
                        number: 1,
                        title: "root",
                        state: "OPEN",
                        url: "p",
                    },
                },
            },
        },
    }));
    const { value } = await call("get_issue", {
        issue_number: 7,
        include_comments: true,
    });
    assert.equal(calls[0].url, "https://api.github.com/graphql");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}-1`);
    assert.equal(calls[0].headers["GraphQL-Features"], "sub_issues");
    assert.deepEqual(
        { ...calls[0].variables },
        {
            owner: "pollinations",
            repo: "pollinations",
            number: 7,
            commentsCount: 5,
        },
    );
    assert.deepEqual(value.comments, [
        { author: "ghost", body: "hi", created_at: "2026-02-03" },
    ]);
    assert.equal(value.issue.comments, undefined);
    assert.equal(value.issue.state, "open");
    assert.deepEqual(value.issue.sub_issues, [
        { number: 8, title: "child", state: "closed", url: "u" },
    ]);
    assert.equal(value.issue.parent_issue.number, 1);
});

test("get_issue reports a missing issue as not_found with a hint", async (t) => {
    const { call } = await connect(t, () => ({
        data: { repository: { issue: null } },
    }));
    const result = await call("get_issue", { issue_number: 99999 });
    assert.equal(result.isError, true);
    assert.equal(result.value.not_found, true);
    assert.match(result.value.hint, /different number/);
});

test("missing token fails before any request", async (t) => {
    const { calls, call } = await connect(t, () => ({}), {});
    const result = await call("get_pr", { pr_number: 1 });
    assert.equal(result.value.error, "GitHub token not configured");
    assert.equal(calls.length, 0);
});

test("search_issues pins the repo, preserves native qualifiers and forwards the cursor", async (t) => {
    const { calls, call } = await connect(t, () => ({
        data: {
            search: {
                issueCount: 40,
                pageInfo: { hasNextPage: true, endCursor: "c2" },
                nodes: [issueNode(1)],
            },
        },
    }));
    const { value } = await call("search_issues", {
        query: "is:closed label:bug",
        cursor: "c1",
    });
    assert.equal(
        calls[0].variables.query,
        "repo:pollinations/pollinations is:issue (is:closed label:bug)",
    );
    assert.equal(calls[0].variables.after, "c1");
    assert.equal(value.next_cursor, "c2");
    assert.equal(value.truncated, true);
    assert.equal(value.matched_total, 40);
    assert.equal(value.issues[0].labels[0], "bug");

    await call("search_issues", { keywords: "crash", state: "open" });
    assert.equal(
        calls[1].variables.query,
        "repo:pollinations/pollinations is:issue is:open crash",
    );
});

test("search_issues rejects queries that escape the repo or the item kind, and keyword cursors", async (t) => {
    const { calls, call } = await connect(t, () => ({}));
    assert.match(
        (await call("search_issues", { query: "(repo:evil/other OR bug)" }))
            .value.error,
        /repo qualifier conflicts/,
    );
    assert.match(
        (await call("search_issues", { query: "is:pr" })).value.error,
        /must target issues/,
    );
    assert.match(
        (await call("search_issues", { query: "is:open", state: "closed" }))
            .value.error,
        /state qualifier conflicts/,
    );
    assert.match(
        (await call("search_issues", { query: "  " })).value.error,
        /must not be blank/,
    );
    assert.match(
        (await call("search_issues", { keywords: "x", cursor: "c" })).value
            .error,
        /cursor requires query/,
    );
    assert.equal(calls.length, 0);
});

test("search_user_issues walks later pages for the exact canonical author line", async (t) => {
    const pages = [
        {
            pageInfo: { hasNextPage: true, endCursor: "next" },
            nodes: [issueNode(1, "**Author:** Bea")],
        },
        {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
                issueNode(2, "text\n**Author:** ada\nmore"),
                issueNode(3, "**Author:** Adam"),
            ],
        },
    ];
    const { calls, call } = await connect(t, () => ({
        data: { search: pages.shift() },
    }));
    const { value } = await call("search_user_issues", {
        discord_username: "Ada",
    });
    assert.deepEqual(
        value.issues.map((i) => i.number),
        [2],
    );
    assert.ok(calls[0].variables.query.includes('"**Author:**" "Ada"'));
    assert.equal(calls[1].variables.after, "next");
});

test("list_milestones omits the cursor when not truncated; list_labels sorts by usage", async (t) => {
    const { call } = await connect(t, ({ query }) =>
        query.includes("Milestones")
            ? {
                  data: {
                      repository: {
                          milestones: {
                              pageInfo: {
                                  hasNextPage: false,
                                  endCursor: "stale",
                              },
                              nodes: [],
                          },
                      },
                  },
              }
            : {
                  data: {
                      repository: {
                          labels: {
                              pageInfo: { hasNextPage: false, endCursor: null },
                              nodes: [
                                  {
                                      name: "a",
                                      color: "1",
                                      issues: { totalCount: 1 },
                                  },
                                  {
                                      name: "b",
                                      color: "2",
                                      issues: { totalCount: 5 },
                                  },
                              ],
                          },
                      },
                  },
              },
    );
    const milestones = (await call("list_milestones")).value;
    assert.equal(milestones.truncated, false);
    assert.equal(milestones.next_cursor, null);
    const labels = (await call("list_labels")).value;
    assert.deepEqual(
        labels.labels.map((l) => l.name),
        ["b", "a"],
    );
});

test("get_issue_history truncates old diffs except the requested edit", async (t) => {
    const long = "x".repeat(600);
    const { call } = await connect(t, () => ({
        data: {
            repository: {
                issue: {
                    number: 5,
                    title: "t",
                    createdAt: "2026-01-01T00:00:00Z",
                    author: { login: "a" },
                    userContentEdits: {
                        totalCount: 2,
                        nodes: [
                            {
                                editedAt: "2026-01-03T10:00:00Z",
                                editor: { login: "e" },
                                diff: long,
                            },
                            {
                                editedAt: "2026-01-02T10:00:00Z",
                                editor: null,
                                diff: long,
                            },
                        ],
                    },
                    timelineItems: {
                        nodes: [
                            {
                                createdAt: "2026-01-04T11:22:33Z",
                                actor: { login: "z" },
                                previousTitle: "old",
                                currentTitle: "t",
                            },
                        ],
                    },
                },
            },
        },
    }));
    const { value } = await call("get_issue_history", {
        issue_number: 5,
        edit_index: 1,
    });
    assert.equal(value.body_edits[0].diff.length, 503);
    assert.equal(value.body_edits[0].truncated, true);
    assert.equal(value.body_edits[1].diff.length, 600);
    assert.equal(value.body_edits[1].truncated, false);
    assert.equal(value.body_edits[1].by, "ghost");
    assert.deepEqual(value.title_changes[0], {
        date: "2026-01-04 11:22",
        by: "z",
        from: "old",
        to: "t",
    });
    const outside = (
        await call("get_issue_history", { issue_number: 5, edit_index: 4 })
    ).value;
    assert.match(outside.error, /outside the 2 fetched/);
});

test("list_prs scopes native search to the repo and refuses injected authors", async (t) => {
    const { calls, call } = await connect(t, () => ({
        data: {
            search: {
                issueCount: 1,
                pageInfo: { hasNextPage: false },
                nodes: [
                    {
                        number: 3,
                        title: "pr",
                        state: "MERGED",
                        isDraft: false,
                        url: "u",
                        author: { login: "octocat" },
                        headRefName: "h",
                        baseRefName: "main",
                        createdAt: "2026-01-01T00:00:00Z",
                        updatedAt: "2026-01-01T00:00:00Z",
                        labels: { nodes: [] },
                    },
                ],
            },
        },
    }));
    const { value } = await call("list_prs", {
        author: "octocat",
        base: "main",
        state: "merged",
    });
    assert.equal(
        calls[0].variables.query,
        'repo:pollinations/pollinations is:pr author:octocat is:merged base:"main"',
    );
    assert.equal(value.prs[0].state, "merged");
    assert.match(
        (await call("list_prs", { author: "octocat is:closed" })).value.error,
        /valid GitHub login/,
    );
    assert.match(
        (await call("list_prs", { query: "is:issue" })).value.error,
        /must target prs/,
    );
    assert.equal(calls.length, 1);
});

test("list_prs without filters lists by state in the repo", async (t) => {
    const { calls, call } = await connect(t, () => ({
        data: {
            repository: {
                pullRequests: {
                    totalCount: 0,
                    pageInfo: { hasNextPage: false },
                    nodes: [],
                },
            },
        },
    }));
    await call("list_prs", { state: "closed", limit: 5 });
    assert.deepEqual(calls[0].variables, {
        owner: "pollinations",
        repo: "pollinations",
        limit: 5,
        states: ["CLOSED"],
    });
});

test("PR REST reads are GET-only against the repo, with diff media type", async (t) => {
    const { calls, call } = await connect(t, ({ url, headers }) => {
        if (url.includes("/files"))
            return [
                {
                    filename: "a.js",
                    status: "modified",
                    additions: 2,
                    deletions: 1,
                    changes: 3,
                    patch: "@@",
                },
            ];
        if (url.includes("/commits"))
            return [
                {
                    sha: "abcdef1234567",
                    html_url: "u",
                    commit: {
                        message: "title\nbody",
                        author: { name: "Ada", date: "2026-03-04T00:00:00Z" },
                    },
                },
            ];
        if (url.includes("/comments"))
            return [
                {
                    id: 1,
                    path: "a.js",
                    original_line: 4,
                    body: "b",
                    user: null,
                    created_at: "2026-03-04T00:00:00Z",
                    html_url: "u",
                },
            ];
        return new Response(`diff via ${headers.Accept}`);
    });
    const files = (await call("get_pr_files", { pr_number: 9 })).value;
    assert.equal(files.total_additions, 2);
    assert.equal(files.files[0].patch, "@@");
    const commits = (await call("get_pr_commits", { pr_number: 9 })).value;
    assert.deepEqual(
        { sha: commits.commits[0].sha, message: commits.commits[0].message },
        { sha: "abcdef1", message: "title" },
    );
    const comments = (await call("get_pr_review_comments", { pr_number: 9 }))
        .value;
    assert.equal(comments.comments[0].line, 4);
    assert.equal(comments.comments[0].author, "unknown");
    const diff = (await call("get_pr_diff", { pr_number: 9 })).value;
    assert.equal(diff.diff, "diff via application/vnd.github.v3.diff");
    for (const c of calls) {
        assert.equal(c.method, "GET");
        assert.ok(
            c.url.startsWith(
                "https://api.github.com/repos/pollinations/pollinations/pulls/9",
            ),
        );
        assert.equal(c.headers.Authorization, `Bearer ${TOKEN}-1`);
    }
});

test("PR REST reads report 404 as not_found", async (t) => {
    const { call } = await connect(
        t,
        () => new Response("nope", { status: 404 }),
    );
    const result = await call("get_pr_diff", { pr_number: 404 });
    assert.equal(result.value.not_found, true);
    assert.equal(result.isError, true);
});

test("get_pr_checks flattens check runs and status contexts", async (t) => {
    const { call } = await connect(t, () => ({
        data: {
            repository: {
                pullRequest: {
                    commits: {
                        nodes: [
                            {
                                commit: {
                                    oid: "1234567890",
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
                                },
                            },
                        ],
                    },
                },
            },
        },
    }));
    const { value } = await call("get_pr_checks", { pr_number: 2 });
    assert.equal(value.overall_state, "FAILURE");
    assert.equal(value.sha, "1234567");
    assert.deepEqual(value.checks, [
        { name: "ci", status: "COMPLETED", conclusion: "FAILURE", url: "d" },
        { name: "legacy", state: "SUCCESS", url: "t" },
    ]);
});

test("get_pr_threads counts resolved and unresolved threads", async (t) => {
    const { call } = await connect(t, () => ({
        data: {
            repository: {
                pullRequest: {
                    reviewThreads: {
                        nodes: [
                            {
                                id: "a",
                                isResolved: true,
                                isOutdated: false,
                                path: "x",
                                line: 1,
                                comments: {
                                    nodes: [
                                        { body: "c", author: { login: "r" } },
                                    ],
                                },
                            },
                            {
                                id: "b",
                                isResolved: false,
                                isOutdated: true,
                                path: null,
                                line: null,
                                comments: { nodes: [] },
                            },
                        ],
                    },
                },
            },
        },
    }));
    const { value } = await call("get_pr_threads", { pr_number: 2 });
    assert.equal(value.resolved, 1);
    assert.equal(value.unresolved, 1);
    assert.equal(value.threads[0].author, "r");
    assert.equal(value.threads[1].first_comment, null);
});

test("get_file_at_ref decodes content, encodes the ref and refuses path traversal", async (t) => {
    const { calls, call } = await connect(t, () => ({
        encoding: "base64",
        content: Buffer.from("héllo\n")
            .toString("base64")
            .replace(/.{8}/g, "$&\n"),
        size: 7,
        sha: "abcdef123",
        html_url: "u",
    }));
    const { value } = await call("get_file_at_ref", {
        file_path: ".github/workflows/ci.yml",
        ref: "feat/x y",
    });
    assert.equal(
        calls[0].url,
        "https://api.github.com/repos/pollinations/pollinations/contents/.github/workflows/ci.yml?ref=feat%2Fx%20y",
    );
    assert.equal(value.content, "héllo\n");
    assert.equal(value.sha, "abcdef1");
    const bad = await connect(t, () => ({}));
    const refused = await bad.client.callTool({
        name: "get_file_at_ref",
        arguments: { file_path: "../../other/repo/contents/x" },
    });
    assert.equal(refused.isError, true);
    assert.equal(bad.calls.length, 0);
});

test("projects: both scopes listed without false truncation; item type follows the content", async (t) => {
    const project = (number, title) => ({
        id: `id${number}`,
        number,
        title,
        shortDescription: null,
        url: "u",
        closed: false,
    });
    const { call } = await connect(t, ({ query }) => {
        if (query.includes("ListOrgProjects"))
            return {
                data: {
                    organization: {
                        projectsV2: {
                            pageInfo: { hasNextPage: false },
                            nodes: [project(1, "Org")],
                        },
                    },
                },
            };
        if (query.includes("ListRepoProjects"))
            return {
                data: {
                    repository: {
                        projectsV2: {
                            pageInfo: { hasNextPage: false },
                            nodes: [project(1, "dup"), project(2, "Repo")],
                        },
                    },
                },
            };
        return {
            data: {
                organization: {
                    projectV2: {
                        title: "Board",
                        items: {
                            nodes: [
                                {
                                    content: {
                                        number: 10,
                                        title: "i",
                                        state: "OPEN",
                                        url: "u",
                                        labels: { nodes: [{ name: "bug" }] },
                                    },
                                    fieldValues: {
                                        nodes: [
                                            {
                                                name: "Todo",
                                                field: { name: "Status" },
                                            },
                                        ],
                                    },
                                },
                                {
                                    content: {
                                        number: 11,
                                        title: "p",
                                        state: "MERGED",
                                        url: "u",
                                    },
                                    fieldValues: {
                                        nodes: [
                                            {
                                                name: "Done",
                                                field: { name: "Status" },
                                            },
                                        ],
                                    },
                                },
                                { content: null, fieldValues: { nodes: [] } },
                            ],
                        },
                    },
                },
            },
        };
    });
    const list = (await call("list_projects", { limit: 1 })).value;
    assert.equal(list.count, 2);
    assert.equal(list.truncated, false);
    assert.deepEqual(
        list.projects.map((p) => [p.number, p.level]),
        [
            [1, "organization"],
            [2, "repository"],
        ],
    );
    const items = (await call("list_project_items", { project_number: 3 }))
        .value;
    assert.deepEqual(
        items.items.map((i) => [i.number, i.type, i.status]),
        [
            [10, "issue", "Todo"],
            [11, "pr", "Done"],
        ],
    );
    const done = (
        await call("list_project_items", { project_number: 3, status: "Done" })
    ).value;
    assert.equal(done.count, 1);
    assert.equal(
        (
            await call("get_project_item", {
                project_number: 3,
                issue_number: 11,
            })
        ).value.item.type,
        "pr",
    );
    assert.match(
        (
            await call("get_project_item", {
                project_number: 3,
                issue_number: 99,
            })
        ).value.error,
        /not found in project #3/,
    );
});

test("get_project reads Status options", async (t) => {
    const { call } = await connect(t, () => ({
        data: {
            organization: {
                projectV2: {
                    title: "Board",
                    shortDescription: "d",
                    url: "u",
                    closed: false,
                    fields: {
                        nodes: [
                            { id: "f", name: "Title" },
                            {
                                id: "s",
                                name: "Status",
                                options: [
                                    { id: "1", name: "Todo", color: "RED" },
                                ],
                            },
                        ],
                    },
                },
            },
        },
    }));
    const { value } = await call("get_project", { project_number: 3 });
    assert.deepEqual(value.status_options, [{ name: "Todo", color: "RED" }]);
});

test("get_repo_overview keeps every requested project", async (t) => {
    const { call } = await connect(t, ({ query }) => {
        if (query.includes("ListOrgProjects"))
            return {
                data: {
                    organization: {
                        projectsV2: {
                            pageInfo: { hasNextPage: false },
                            nodes: Array.from({ length: 26 }, (_, i) => ({
                                id: `${i}`,
                                number: i,
                                title: `${i}`,
                                url: "u",
                                closed: false,
                            })),
                        },
                    },
                },
            };
        if (query.includes("ListRepoProjects"))
            return { data: { repository: null } };
        return {
            data: {
                repository: {
                    openIssues: { totalCount: 3 },
                    closedIssues: { totalCount: 4 },
                    issues: { nodes: [] },
                    labels: { nodes: [] },
                    milestones: { nodes: [] },
                },
            },
        };
    });
    const { value } = await call("get_repo_overview", { issues_limit: 50 });
    assert.deepEqual(value.issue_counts, { open: 3, closed: 4 });
    assert.equal(value.projects.length, 26);
    const without = (
        await call("get_repo_overview", { include_projects: false })
    ).value;
    assert.equal(without.projects, undefined);
});

test("github_request graphql runs with the read token and injected variables, preserving partial data", async (t) => {
    const { calls, call } = await connect(t, () => ({
        data: { repository: null },
        errors: [{ message: "field unavailable" }],
    }));
    const result = await call("github_request", {
        graphql_query:
            "query { repository(owner: $owner, name: $repo) { name } }",
        limit: 30,
    });
    assert.deepEqual(calls[0].variables, {
        owner: "pollinations",
        repo: "pollinations",
        limit: 30,
    });
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}-1`);
    assert.deepEqual(result.value.data, { repository: null });
    assert.equal(result.value.partial, true);
    assert.equal(result.isError, undefined);
});

test("github_request refuses mutations and subscriptions without calling GitHub", async (t) => {
    const { calls, call } = await connect(t, () => ({}));
    for (const query of [
        "mutation { addComment(input: {}) { clientMutationId } }",
        "# read\n  mutation Close { closeIssue(input: {}) { clientMutationId } }",
        "subscription { x }",
    ]) {
        const result = await call("github_request", { graphql_query: query });
        assert.match(result.value.error, /read-only/);
        assert.equal(result.isError, true);
    }
    assert.equal(calls.length, 0);
    // The word inside a string or comment is not an operation.
    assert.equal(
        hasGraphqlWrite(
            'query { search(query: "mutation bug", type: ISSUE, first: 1) { issueCount } } # mutation',
        ),
        false,
    );
});

test("github_request rest_endpoint stays in the repo, normalizes the query and pins paging", async (t) => {
    const { calls, call } = await connect(t, () => [{ id: 1 }]);
    const ok = (
        await call("github_request", {
            rest_endpoint: "/issues?state=open&page=99",
            limit: 20,
            page: 2,
        })
    ).value;
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, "/repos/pollinations/pollinations/issues");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        state: "open",
        page: "2",
        per_page: "20",
    });
    assert.equal(calls[0].method, "GET");
    assert.deepEqual(ok.data, [{ id: 1 }]);
    assert.equal(ok.truncated, false);

    const last = (
        await call("github_request", { rest_endpoint: "issues", page: 10 })
    ).value;
    assert.equal(last.truncated, true);

    for (const endpoint of ["../../other/repo/issues", "%2e%2e/%2e%2e/x"]) {
        const refused = (
            await call("github_request", { rest_endpoint: endpoint })
        ).value;
        assert.match(refused.error, /must stay inside/);
    }
    assert.equal(calls.length, 2);
});

test("github_request rest_url must be api.github.com and reports non-200 statuses", async (t) => {
    const { calls, call } = await connect(
        t,
        () => new Response("{}", { status: 403 }),
    );
    for (const rest_url of [
        "https://evil.test/https://api.github.com/",
        "https://api.github.com.evil.test/x",
        "https://api.github.com@evil.test/x",
        "http://api.github.com/users/octocat",
    ]) {
        assert.match(
            (await call("github_request", { rest_url })).value.error,
            /must start with https:\/\/api\.github\.com\//,
        );
    }
    assert.equal(calls.length, 0);
    const forbidden = (
        await call("github_request", {
            rest_url: "https://api.github.com/users/octocat",
        })
    ).value;
    assert.equal(forbidden.error, "GitHub API returned 403");
    assert.equal(calls.length, 1);
});

test("github_request request mode routes by intent and rejects author injection", async (t) => {
    const { calls, call } = await connect(t, ({ query }) => {
        if (query.includes("SearchPullRequests"))
            return {
                data: {
                    search: {
                        issueCount: 0,
                        pageInfo: { hasNextPage: false },
                        nodes: [],
                    },
                },
            };
        return {
            data: {
                repository: {
                    open: { totalCount: 1 },
                    closed: { totalCount: 2 },
                    issues: { nodes: [] },
                },
            },
        };
    });
    const prs = (
        await call("github_request", {
            request: "PRs by author",
            author: "octocat",
        })
    ).value;
    assert.equal(prs.data.issues, undefined);
    assert.equal(prs.data.pull_requests.author, "octocat");
    assert.equal(prs.data.pull_requests.state, "all");
    assert.ok(calls[0].variables.query.includes("author:octocat"));

    const bug = (await call("github_request", { request: "bug report" })).value;
    assert.deepEqual(bug.data.issues.counts, { open: 1, closed: 2 });
    assert.equal(bug.data.pull_requests, undefined);

    const closed = (await call("github_request", { request: "closed PRs" }))
        .value;
    assert.equal(closed.data.pull_requests.state, "closed");

    const before = calls.length;
    assert.match(
        (
            await call("github_request", {
                request: "issues",
                author: "octocat is:closed",
            })
        ).value.error,
        /valid GitHub login/,
    );
    assert.equal(calls.length, before);
});

test("github_request author search honors include_body", async (t) => {
    const { calls, call } = await connect(t, () => ({
        data: {
            search: {
                issueCount: 2,
                pageInfo: { hasNextPage: true },
                nodes: [issueNode(9, "private body")],
            },
        },
    }));
    const noBody = (
        await call("github_request", {
            request: "issues",
            author: "octocat",
            limit: 1,
        })
    ).value;
    assert.equal(noBody.data.issues.matched_total, 2);
    assert.equal(noBody.data.issues.truncated, true);
    assert.equal("body" in noBody.data.issues.items[0], false);
    assert.ok(!calls[0].query.includes(" body "));
    const withBody = (
        await call("github_request", {
            request: "issues",
            author: "octocat",
            include_body: true,
        })
    ).value;
    assert.equal(withBody.data.issues.items[0].body, "private body");
});

test("buildScopedSearchQuery pins scope and keeps native qualifiers", () => {
    assert.equal(
        buildScopedSearchQuery("is:merged author:ada", {
            repository: "pollinations/pollinations",
            kind: "pr",
        }),
        "repo:pollinations/pollinations is:pr (is:merged author:ada)",
    );
    assert.equal(
        buildScopedSearchQuery("review:approved", {
            repository: "pollinations/pollinations",
            kind: "pr",
            state: "merged",
        }),
        "repo:pollinations/pollinations is:pr (review:approved) is:merged",
    );
});

test("responses over the byte cap fail instead of being buffered", async (t) => {
    const { call } = await connect(
        t,
        () =>
            new Response("x", {
                headers: { "content-length": String(6 * 1024 * 1024) },
            }),
    );
    const result = await call("get_pr_diff", { pr_number: 1 });
    assert.equal(result.value.error, "GitHub response is too large");
});

test("buildScopedSearchQuery refuses org/user/owner qualifiers", () => {
    for (const q of ["org:other bug", "user:someone bug", "(owner:x) bug"]) {
        assert.match(
            buildScopedSearchQuery(q, { repository: "o/r", kind: "issue" })
                .error,
            /conflicts with the configured repository/,
        );
    }
});

test("authorNames reads the bot's backticked Author line with UID", () => {
    assert.deepEqual(authorNames("**Author:** `Ada` (UID: `42`)"), ["ada"]);
    assert.deepEqual(authorNames("**Authors:** `ada`, `bea`"), ["ada", "bea"]);
    assert.deepEqual(authorNames("text"), []);
});

test("search_user_issues matches the backticked author line", async (t) => {
    const { call } = await connect(t, () => ({
        data: {
            search: {
                pageInfo: { hasNextPage: false },
                nodes: [issueNode(7, "**Author:** `Ada` (UID: `42`)")],
            },
        },
    }));
    const { value } = await call("search_user_issues", {
        discord_username: "ada",
    });
    assert.deepEqual(
        value.issues.map((i) => i.number),
        [7],
    );
});

test("projects: empty result explains the repository-scoped token", async (t) => {
    const { call } = await connect(t, () => ({
        errors: [{ message: "nope" }],
    }));
    const { value } = await call("list_projects", {});
    assert.match(value.message, /GITHUB_PROJECT_PAT/);
});

test("mints one read-only, repo-scoped installation token with a valid RS256 JWT and caches it", async (t) => {
    const { call, calls, mints } = await connect(t, () => ({
        data: { repository: { issue: null } },
    }));
    await call("get_issue", { issue_number: 1 });
    await call("get_issue", { issue_number: 2 });
    assert.equal(mints.length, 1);
    assert.equal(calls.length, 2);
    assert.match(mints[0].url, /\/app\/installations\/456\/access_tokens$/);
    assert.deepEqual(JSON.parse(mints[0].init.body), {
        repositories: ["pollinations"],
        permissions: {
            contents: "read",
            issues: "read",
            pull_requests: "read",
            metadata: "read",
        },
    });
    const [h, c, sig] = mints[0].init.headers.Authorization.slice(7).split(".");
    const dec = (x) => JSON.parse(Buffer.from(x, "base64url").toString());
    assert.deepEqual(dec(h), { alg: "RS256", typ: "JWT" });
    assert.equal(dec(c).iss, "123");
    const { createVerify } = await import("node:crypto");
    assert.ok(
        createVerify("RSA-SHA256")
            .update(`${h}.${c}`)
            .verify(KEY.publicKey, Buffer.from(sig, "base64url")),
    );
});

test("accepts a PKCS#1 App key (GitHub's download format)", async (t) => {
    const { call, mints } = await connect(
        t,
        () => ({ data: { repository: { issue: null } } }),
        { ...APP_ENV, GITHUB_PRIVATE_KEY: pem("pkcs1").privateKey },
    );
    await call("get_issue", { issue_number: 1 });
    assert.equal(mints.length, 1);
});

test("renews the token five minutes before its hour is up", async (t) => {
    let clock = 1_000_000;
    const { call, calls, mints } = await connect(
        t,
        () => ({ data: { repository: { issue: null } } }),
        APP_ENV,
        () => clock,
    );
    await call("get_issue", { issue_number: 1 });
    clock += 54 * 60_000;
    await call("get_issue", { issue_number: 1 });
    assert.equal(mints.length, 1);
    clock += 2 * 60_000;
    await call("get_issue", { issue_number: 1 });
    assert.equal(mints.length, 2);
    assert.equal(calls[2].headers.Authorization, `Bearer ${TOKEN}-2`);
});

test("never falls back to a PAT: missing or failing App auth is an error", async (t) => {
    const { call, calls } = await connect(t, () => ({}), {
        GITHUB_PROJECT_PAT: "pat",
        GITHUB_READ_TOKEN: "old",
    });
    const res = await call("get_issue", { issue_number: 1 });
    assert.ok(res.isError || res.value.error);
    assert.equal(calls.length, 0);
});

test("projects use GITHUB_PROJECT_PAT when set, other reads keep the app token", async (t) => {
    const { call, calls } = await connect(
        t,
        () => ({ data: { organization: null, repository: null } }),
        { ...APP_ENV, GITHUB_PROJECT_PAT: "pat" },
    );
    await call("list_projects", {});
    await call("get_issue", { issue_number: 1 });
    const auths = calls.map((c) => c.headers.Authorization);
    assert.equal(auths[0], "Bearer pat");
    assert.equal(auths.at(-1), `Bearer ${TOKEN}-1`);
});

test("labels and milestones are cached for 300s", async (t) => {
    let clock = 5_000_000;
    const { call, calls } = await connect(
        t,
        () => ({
            data: {
                repository: {
                    labels: { nodes: [], pageInfo: {} },
                    milestones: { nodes: [], pageInfo: {} },
                },
            },
        }),
        APP_ENV,
        () => clock,
    );
    await call("list_labels", {});
    await call("list_labels", {});
    await call("list_milestones", {});
    await call("list_milestones", {});
    assert.equal(calls.length, 2);
    clock += 301_000;
    await call("list_labels", {});
    assert.equal(calls.length, 3);
});
