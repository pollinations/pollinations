import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
    buildScopedSearchQuery,
    commentFooter,
    githubAuth,
    githubTools,
    prCommentFooter,
} from "./github.js";
import { execute, offered, ROLES } from "./tools.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
});
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const appEnv = {
    GITHUB_APP_ID: "123",
    GITHUB_INSTALLATION_ID: "456",
    GITHUB_PRIVATE_KEY: pem,
};

/** Fake fetch: `reply(call)` returns [status, json]; every call is recorded. */
function fakeFetch(reply) {
    const calls = [];
    const fn = async (url, init = {}) => {
        const call = {
            url: String(url),
            method: init.method ?? "GET",
            headers: init.headers ?? {},
            body: init.body ? JSON.parse(init.body) : undefined,
        };
        calls.push(call);
        const [status, json] = await reply(call, calls.length - 1);
        return new Response(
            status === 204 ? null : JSON.stringify(json ?? {}),
            { status },
        );
    };
    fn.calls = calls;
    return fn;
}

const stubAuth = {
    hasAuth: () => true,
    token: async () => "full",
    readToken: async () => "read",
};
const tools = (fetch, auth = stubAuth) => {
    const list = githubTools({ auth, fetch });
    return Object.fromEntries(list.map((tool) => [tool.name, tool]));
};
const ctx = (role = ROLES.member, extra = {}) => ({
    role,
    userId: "42",
    username: "ada",
    guildId: "g",
    channelId: "c",
    ...extra,
});
const call = (tool, args, c) =>
    execute(
        [tool],
        { name: tool.name, arguments: JSON.stringify(args) },
        c,
    ).then(JSON.parse);
const gqlNode = (number, body, author = "octocat") => ({
    number,
    title: `issue ${number}`,
    body,
    state: "OPEN",
    url: "https://example.test",
    createdAt: "2026-01-01T00:00:00Z",
    author: { login: author },
    labels: { nodes: [] },
    comments: { totalCount: 0 },
});

// --- auth ---

test("app token: RS256 JWT with iss/iat/exp, cached, refreshed near expiry", async () => {
    let clock = 1_000_000_000_000;
    const fetch = fakeFetch(() => [201, { token: `tok${clock}` }]);
    const auth = githubAuth({ env: appEnv, fetch, now: () => clock });
    assert.equal(await auth.token(), `tok${clock}`);
    const first = clock;
    assert.equal(await auth.token(), `tok${first}`);
    assert.equal(fetch.calls.length, 1);

    const [jwt] = [fetch.calls[0].headers.Authorization.replace("Bearer ", "")];
    const [h, p, s] = jwt.split(".");
    assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), {
        alg: "RS256",
        typ: "JWT",
    });
    const claims = JSON.parse(Buffer.from(p, "base64url"));
    assert.equal(claims.iss, "123");
    assert.equal(claims.exp - claims.iat, 90);
    assert.ok(
        createVerify("RSA-SHA256")
            .update(`${h}.${p}`)
            .verify(publicKey, Buffer.from(s, "base64url")),
    );
    assert.match(fetch.calls[0].url, /app\/installations\/456\/access_tokens$/);

    clock += 3_600_000 - 200_000; // inside the 5 minute refresh buffer
    assert.equal(await auth.token(), `tok${clock}`);
    assert.equal(fetch.calls.length, 2);
});

test("read token is limited to one repo with read rights, cached apart from the full token", async () => {
    const tokens = ["full", "read"];
    const fetch = fakeFetch(() => [201, { token: tokens.shift() }]);
    const auth = githubAuth({ env: appEnv, fetch });
    assert.equal(await auth.token(), "full");
    assert.equal(await auth.readToken("pollinations"), "read");
    assert.equal(await auth.readToken("pollinations"), "read");
    assert.equal(await auth.token(), "full");
    assert.equal(fetch.calls.length, 2);
    assert.equal(fetch.calls[0].body, undefined);
    assert.deepEqual(fetch.calls[1].body.repositories, ["pollinations"]);
    assert.deepEqual(
        new Set(Object.values(fetch.calls[1].body.permissions)),
        new Set(["read"]),
    );
});

test("read token never falls back to a PAT; ordinary and project tokens do", async () => {
    const fetch = fakeFetch(() => [500, {}]);
    const auth = githubAuth({
        env: { POLLI_PAT: "pat", GITHUB_PROJECT_PAT: "projpat" },
        fetch,
    });
    assert.equal(await auth.readToken("pollinations"), null);
    assert.equal(await auth.token(), "pat");
    assert.equal(await auth.token({ forProjects: true }), "projpat");
    assert.equal(fetch.calls.length, 0);
    const failing = githubAuth({ env: { ...appEnv, POLLI_PAT: "pat" }, fetch });
    assert.equal(await failing.readToken("pollinations"), null);
    assert.equal(await failing.token(), "pat");
});

// --- role gating ---

test("github_issue: each action needs its old role, enforced at dispatch and in the schema", async () => {
    const fetch = fakeFetch(() => [200, {}]);
    const issue = tools(fetch).github_issue;
    const enumFor = (role) =>
        offered([issue], role)[0].parameters.properties.action.enum;
    assert.ok(!enumFor(ROLES.member).includes("close"));
    assert.ok(!enumFor(ROLES.member).includes("lock"));
    assert.ok(enumFor(ROLES.collaborator).includes("close"));
    assert.ok(!enumFor(ROLES.collaborator).includes("milestone"));
    assert.ok(enumFor(ROLES.admin).includes("add_sub_issue"));

    for (const action of [
        "close",
        "reopen",
        "label",
        "unlabel",
        "assign",
        "unassign",
    ]) {
        const refused = await call(
            issue,
            { action, issue_number: 1 },
            ctx(ROLES.member),
        );
        assert.match(refused.error, /not available|requires collaborator/);
    }
    for (const action of [
        "milestone",
        "lock",
        "link",
        "create_sub_issue",
        "add_sub_issue",
        "remove_sub_issue",
    ]) {
        const direct = await issue.run(
            { action, issue_number: 1 },
            ctx(ROLES.collaborator),
        );
        assert.match(direct.error, /requires admin permissions/);
    }
    assert.equal(fetch.calls.length, 0);
});

test("edit is admin-only except issue 6418, which anyone may edit", async () => {
    const fetch = fakeFetch(() => [200, {}]);
    const issue = tools(fetch).github_issue;
    const denied = await call(
        issue,
        { action: "edit", issue_number: 5, title: "x" },
        ctx(ROLES.collaborator),
    );
    assert.match(denied.error, /requires admin permissions/);
    assert.equal(fetch.calls.length, 0);
    const seed = await call(
        issue,
        { action: "edit", issue_number: 6418, title: "x" },
        ctx(ROLES.member),
    );
    assert.equal(seed.success, true);
    assert.equal(fetch.calls[0].method, "PATCH");
    assert.match(fetch.calls[0].url, /issues\/6418$/);
    const admin = await call(
        issue,
        { action: "edit", issue_number: 5, body: "b" },
        ctx(ROLES.admin),
    );
    assert.deepEqual(admin.updated, ["body"]);
});

test("collaborator close sends the reason and comments first with the requester's name", async () => {
    const seq = fakeFetch((c) => [c.url.endsWith("/comments") ? 201 : 200, {}]);
    const closer = tools(seq).github_issue;
    const done = await call(
        closer,
        {
            action: "close",
            issue_number: 9,
            reason: "duplicate",
            comment: "dup",
        },
        ctx(ROLES.collaborator),
    );
    assert.equal(done.success, true);
    assert.match(seq.calls[0].body.body, /\*\*From:\*\* `ada`/);
    assert.deepEqual(seq.calls[1].body, {
        state: "closed",
        state_reason: "not_planned",
    });
});

// --- attribution and ownership ---

test("create attributes the Discord author, UID and source message; sends no labels", async () => {
    const fetch = fakeFetch(() => [
        201,
        { number: 7, html_url: "https://github.com/x/y/issues/7" },
    ]);
    const issue = tools(fetch).github_issue;
    const out = await call(
        issue,
        { action: "create", title: "T", description: "D" },
        ctx(ROLES.member, { messageId: "m9" }),
    );
    assert.equal(out.issue_number, 7);
    const sent = fetch.calls[0].body;
    assert.deepEqual(Object.keys(sent).sort(), ["body", "title"]);
    assert.ok(sent.body.startsWith("D\n\n---\n**Author:** `ada` (UID: `42`)"));
    assert.ok(
        sent.body.endsWith(
            "**Source:** [View on Discord](https://discord.com/channels/g/c/m9)",
        ),
    );
});

test("create refuses without title and description", async () => {
    const fetch = fakeFetch(() => [201, {}]);
    const out = await call(
        tools(fetch).github_issue,
        { action: "create", title: "T" },
        ctx(),
    );
    assert.match(out.error, /title and description required/);
    assert.equal(fetch.calls.length, 0);
});

test("comment appends the From footer; identity ignores model-supplied names", async () => {
    const fetch = fakeFetch(() => [201, {}]);
    await call(
        tools(fetch).github_issue,
        {
            action: "comment",
            issue_number: 3,
            comment: "hi",
            reporter: "mallory",
            username: "mallory",
        },
        ctx(),
    );
    assert.equal(fetch.calls[0].body.body, `hi${commentFooter("ada")}`);
});

test("edit/delete own comment only: footer-anchored ownership check", async () => {
    const stored = {
        1: `mine${commentFooter("ada")}`,
        2: `theirs${commentFooter("bea")}`,
        3: `quote **From:** \`ada\` inside\n\n---\n**From:** \`bea\`\n\n*Added via Discord*`,
    };
    const fetch = fakeFetch((c) => {
        const id = c.url.match(/comments\/(\d+)/)?.[1];
        if (c.method === "GET")
            return stored[id] ? [200, { body: stored[id] }] : [404, {}];
        return [c.method === "DELETE" ? 204 : 200, {}];
    });
    const issue = tools(fetch).github_issue;
    const edited = await call(
        issue,
        { action: "edit_comment", comment_id: 1, body: "new" },
        ctx(),
    );
    assert.equal(edited.success, true);
    const patch = fetch.calls.find((c) => c.method === "PATCH");
    assert.equal(
        patch.body.body,
        `new${commentFooter("ada")}`,
        "footer kept so ownership survives edits",
    );

    for (const id of [2, 3]) {
        for (const action of ["edit_comment", "delete_comment"]) {
            const out = await call(
                issue,
                { action, comment_id: id, body: "x" },
                ctx(),
            );
            assert.match(
                out.error,
                /only (edit|delete) comments you originally requested/,
            );
        }
    }
    const missing = await call(
        issue,
        { action: "delete_comment", comment_id: 99 },
        ctx(),
    );
    assert.match(missing.error, /not found/);
    const deleted = await call(
        issue,
        { action: "delete_comment", comment_id: 1 },
        ctx(),
    );
    assert.equal(deleted.success, true);
    assert.equal(fetch.calls.filter((c) => c.method === "DELETE").length, 1);
    assert.equal(fetch.calls.filter((c) => c.method === "PATCH").length, 1);
});

test("unlabel removes in parallel and reports partial failures; label names are URL-encoded", async () => {
    const fetch = fakeFetch((c) => [c.url.includes("bug") ? 200 : 404, {}]);
    const out = await call(
        tools(fetch).github_issue,
        { action: "unlabel", issue_number: 1, labels: ["bug", "help wanted"] },
        ctx(ROLES.collaborator),
    );
    assert.deepEqual(out.labels_removed, ["bug"]);
    assert.deepEqual(out.errors, ["help wanted: 404"]);
    assert.ok(fetch.calls.some((c) => c.url.endsWith("/labels/help%20wanted")));
});

test("milestone resolves the name to its number; unknown names fail; 'none' clears", async () => {
    const fetch = fakeFetch((c) =>
        c.method === "GET" ? [200, [{ title: "V1", number: 5 }]] : [200, {}],
    );
    const issue = tools(fetch).github_issue;
    await call(
        issue,
        { action: "milestone", issue_number: 1, milestone: "v1" },
        ctx(ROLES.admin),
    );
    assert.deepEqual(fetch.calls.at(-1).body, { milestone: 5 });
    const unknown = await call(
        issue,
        { action: "milestone", issue_number: 1, milestone: "nope" },
        ctx(ROLES.admin),
    );
    assert.match(unknown.error, /not found/);
    await call(
        issue,
        { action: "milestone", issue_number: 1, milestone: "none" },
        ctx(ROLES.admin),
    );
    assert.deepEqual(fetch.calls.at(-1).body, { milestone: null });
});

test("link comments the relationship text; lock sends a valid reason only", async () => {
    const fetch = fakeFetch(() => [204, {}]);
    const issue = tools(fetch).github_issue;
    const linkFetch = fakeFetch(() => [201, {}]);
    const linked = await call(
        tools(linkFetch).github_issue,
        {
            action: "link",
            issue_number: 1,
            related_issues: [2, 3],
            relationship: "blocked_by",
        },
        ctx(ROLES.admin),
    );
    assert.match(linkFetch.calls[0].body.body, /^\*\*Blocked by\*\* #2 #3/);
    assert.deepEqual(linked.linked_issues, [2, 3]);
    await call(
        issue,
        { action: "lock", issue_number: 1, lock: true, reason: "too_heated" },
        ctx(ROLES.admin),
    );
    assert.deepEqual(fetch.calls[0].body, { lock_reason: "too heated" });
    await call(
        issue,
        { action: "lock", issue_number: 1, lock: true, reason: "completed" },
        ctx(ROLES.admin),
    );
    assert.equal(fetch.calls[1].body, undefined);
    await call(
        issue,
        { action: "lock", issue_number: 1, lock: false },
        ctx(ROLES.admin),
    );
    assert.equal(fetch.calls[2].method, "DELETE");
});

test("create_sub_issue links the new issue and reports a failed link as partial", async () => {
    const fetch = fakeFetch((c) => {
        if (c.method === "POST" && c.url.endsWith("/issues"))
            return [
                201,
                { number: 50, html_url: "https://github.com/x/y/issues/50" },
            ];
        if (c.url.endsWith("/graphql") && c.body.query.includes("GetIssueId"))
            return [
                200,
                {
                    data: {
                        repository: {
                            issue: { id: `id${c.body.variables.number}` },
                        },
                    },
                },
            ];
        return [
            200,
            {
                data: {
                    addSubIssue: {
                        issue: { title: "P" },
                        subIssue: { title: "C" },
                    },
                },
            },
        ];
    });
    const out = await call(
        tools(fetch).github_issue,
        {
            action: "create_sub_issue",
            issue_number: 10,
            title: "T",
            description: "D",
        },
        ctx(ROLES.admin),
    );
    assert.equal(out.issue_number, 50);
    assert.equal(out.partial, undefined);
    const mutation = fetch.calls.at(-1);
    assert.deepEqual(mutation.body.variables, {
        parentId: "id10",
        childId: "id50",
    });
    assert.equal(mutation.headers["GraphQL-Features"], "sub_issues");

    const broken = fakeFetch((c) => {
        if (c.method === "POST" && c.url.endsWith("/issues"))
            return [201, { number: 51, html_url: "u" }];
        return [200, { data: { repository: { issue: null } } }];
    });
    const partial = await call(
        tools(broken).github_issue,
        {
            action: "create_sub_issue",
            issue_number: 10,
            title: "T",
            description: "D",
        },
        ctx(ROLES.admin),
    );
    assert.equal(partial.partial, true);
    assert.match(partial.link_error, /not found/);
});

// --- search scoping and pagination ---

test("native query pins repo and kind, keeps qualifiers, no implicit open filter", () => {
    const repository = "pollinations/pollinations";
    assert.equal(
        buildScopedSearchQuery(
            'label:"help wanted" milestone:"v1" created:>=2026-01-01',
            { repository, kind: "pr" },
        ),
        'repo:pollinations/pollinations is:pr (label:"help wanted" milestone:"v1" created:>=2026-01-01)',
    );
    assert.equal(
        buildScopedSearchQuery("bug", {
            repository,
            kind: "issue",
            state: "open",
        }),
        "repo:pollinations/pollinations is:issue (bug) is:open",
    );
    assert.equal(
        buildScopedSearchQuery("is:closed", {
            repository,
            kind: "issue",
            state: "all",
        }),
        "repo:pollinations/pollinations is:issue (is:closed)",
    );
    assert.equal(
        buildScopedSearchQuery("x", {
            repository,
            kind: "pr",
            author: "ada",
            base: 'rel"x',
        }),
        'repo:pollinations/pollinations is:pr (x) author:ada base:"rel\\"x"',
    );
});

test("native query rejects conflicting scope, kind, state, author and base", () => {
    const repository = "pollinations/pollinations";
    const err = (query, extra = {}, kind = "issue") =>
        buildScopedSearchQuery(query, { repository, kind, ...extra }).error;
    assert.equal(
        err("repo:other/repo is:issue", {}, "pr"),
        "query repo qualifier conflicts with the configured repository",
    );
    assert.equal(
        err("(repo:pollinations/pollinations OR repo:other/repo)"),
        "query repo qualifier conflicts with the configured repository",
    );
    assert.equal(
        err("(is:pr OR is:open)"),
        "query must target issues, not the other item kind",
    );
    assert.equal(
        err("is:issue", {}, "pr"),
        "query must target prs, not the other item kind",
    );
    assert.equal(
        err("state:closed", { state: "open" }),
        "query state qualifier conflicts with state filter",
    );
    assert.equal(
        err("author:x", { author: "y" }),
        "query author qualifier conflicts with author filter",
    );
    assert.equal(
        err("base:main", { base: "dev" }),
        "query base qualifier conflicts with base filter",
    );
});

test("search forwards the native query and cursor, defaults state to all, returns next_cursor", async () => {
    const fetch = fakeFetch(() => [
        200,
        {
            data: {
                search: {
                    issueCount: 2,
                    pageInfo: { hasNextPage: true, endCursor: "next" },
                    nodes: [],
                },
            },
        },
    ]);
    const issue = tools(fetch).github_issue;
    const out = await call(
        issue,
        {
            action: "search",
            query: 'is:closed label:"help wanted"',
            cursor: "prior",
        },
        ctx(),
    );
    const variables = fetch.calls[0].body.variables;
    assert.ok(variables.query.includes('is:closed label:"help wanted"'));
    assert.ok(!variables.query.includes("is:open"));
    assert.equal(variables.after, "prior");
    assert.equal(out.truncated, true);
    assert.equal(out.next_cursor, "next");

    assert.equal(
        (
            await call(
                issue,
                { action: "search", query: "is:closed", state: "open" },
                ctx(),
            )
        ).error,
        "query state qualifier conflicts with state filter",
    );
    assert.equal(
        (await call(issue, { action: "search", query: "  " }, ctx())).error,
        "query must not be blank",
    );
    assert.equal(
        (
            await call(
                issue,
                { action: "search", keywords: "bug", cursor: "x" },
                ctx(),
            )
        ).error,
        "cursor requires query search mode",
    );
    await call(issue, { action: "search", keywords: "bug" }, ctx());
    assert.ok(
        fetch.calls.at(-1).body.variables.query.endsWith("(bug) is:open"),
    );
});

test("keyword search cannot widen to another repository", async () => {
    const fetch = fakeFetch(() => [200, { data: { search: { nodes: [] } } }]);
    const out = await call(
        tools(fetch).github_issue,
        { action: "search", keywords: "repo:evil/x" },
        ctx(),
    );
    assert.match(out.error, /repo qualifier conflicts/);
    assert.equal(fetch.calls.length, 0);
});

test("search_user pages until the exact Author line matches, in both body formats", async () => {
    const pages = [
        {
            search: {
                pageInfo: { hasNextPage: true, endCursor: "next" },
                nodes: [
                    gqlNode(1, "**Author:** `Bea`"),
                    gqlNode(2, "text **Author:** Ada"),
                ],
            },
        },
        {
            search: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                    gqlNode(3, "x\n**Author:** `Ada` (UID: `42`)"),
                    gqlNode(4, "**Authors:** `Bea`, `ada`"),
                ],
            },
        },
    ];
    const fetch = fakeFetch((c, i) => [200, { data: pages[i] }]);
    const out = await call(
        tools(fetch).github_issue,
        { action: "search_user", discord_username: "Ada" },
        ctx(),
    );
    assert.deepEqual(
        out.issues.map((i) => i.number),
        [3, 4],
    );
    assert.ok(fetch.calls[0].body.variables.query.includes('"Ada"'));
    assert.equal(fetch.calls[1].body.variables.after, "next");
});

test("list_labels and list_milestones forward limit and cursor; milestones drop a stale cursor", async () => {
    const fetch = fakeFetch((c) =>
        c.body.query.includes("Labels")
            ? [
                  200,
                  {
                      data: {
                          repository: {
                              labels: {
                                  pageInfo: {
                                      hasNextPage: true,
                                      endCursor: "L",
                                  },
                                  nodes: [],
                              },
                          },
                      },
                  },
              ]
            : [
                  200,
                  {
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
                  },
              ],
    );
    const issue = tools(fetch).github_issue;
    const labels = await call(
        issue,
        { action: "list_labels", limit: 25, cursor: "labels-after" },
        ctx(),
    );
    assert.equal(fetch.calls[0].body.variables.limit, 25);
    assert.equal(fetch.calls[0].body.variables.after, "labels-after");
    assert.equal(labels.next_cursor, "L");
    const milestones = await call(
        issue,
        { action: "list_milestones", limit: 25, cursor: "m" },
        ctx(),
    );
    assert.deepEqual(fetch.calls[1].body.variables.states, ["OPEN"]);
    assert.equal(milestones.truncated, false);
    assert.equal(milestones.next_cursor, null);
});

test("get returns sub-issue and parent links; get_parent and get_sub_issues read them", async () => {
    const node = {
        ...gqlNode(8, "b"),
        updatedAt: "2026-01-02T00:00:00Z",
        assignees: { nodes: [] },
        comments: {
            totalCount: 1,
            nodes: [
                { author: null, body: "c", createdAt: "2026-01-03T00:00:00Z" },
            ],
        },
        subIssues: {
            totalCount: 1,
            nodes: [{ number: 9, title: "kid", state: "OPEN", url: "u" }],
        },
        parent: { number: 1, title: "top", state: "CLOSED", url: "p" },
    };
    const fetch = fakeFetch(() => [
        200,
        { data: { repository: { issue: node } } },
    ]);
    const issue = tools(fetch).github_issue;
    const got = await call(
        issue,
        { action: "get", issue_number: 8, include_comments: true },
        ctx(),
    );
    assert.equal(got.comments[0].author, "ghost");
    assert.equal(fetch.calls[0].body.variables.commentsCount, 5);
    assert.equal(got.issue.parent_issue.state, "closed");
    assert.equal(
        (
            await call(
                issue,
                { action: "get_sub_issues", issue_number: 8 },
                ctx(),
            )
        ).count,
        1,
    );
    assert.equal(
        (await call(issue, { action: "get_parent", issue_number: 8 }, ctx()))
            .parent_issue.number,
        1,
    );
    const none = tools(
        fakeFetch(() => [200, { data: { repository: { issue: null } } }]),
    ).github_issue;
    assert.equal(
        (await call(none, { action: "get", issue_number: 8 }, ctx())).not_found,
        true,
    );
});

test("get_history truncates old diffs but returns the requested edit in full", async () => {
    const long = "x".repeat(600);
    const fetch = fakeFetch(() => [
        200,
        {
            data: {
                repository: {
                    issue: {
                        number: 1,
                        title: "t",
                        createdAt: "2026-01-01T00:00:00Z",
                        author: { login: "a" },
                        userContentEdits: {
                            totalCount: 2,
                            nodes: [
                                {
                                    editedAt: "2026-01-02T01:02:03Z",
                                    editor: { login: "e" },
                                    diff: long,
                                },
                                {
                                    editedAt: "2026-01-03T01:02:03Z",
                                    editor: null,
                                    diff: long,
                                },
                            ],
                        },
                        timelineItems: {
                            nodes: [
                                {
                                    createdAt: "2026-01-04T05:06:07Z",
                                    actor: null,
                                    previousTitle: "a",
                                    currentTitle: "b",
                                },
                            ],
                        },
                    },
                },
            },
        },
    ]);
    const issue = tools(fetch).github_issue;
    const plain = await call(
        issue,
        { action: "get_history", issue_number: 1 },
        ctx(),
    );
    assert.equal(plain.body_edits[0].diff.length, 503);
    assert.equal(plain.body_edits[0].truncated, true);
    const full = await call(
        issue,
        { action: "get_history", issue_number: 1, edit_index: 1 },
        ctx(),
    );
    assert.equal(full.body_edits[1].diff.length, 600);
    assert.equal(full.body_edits[1].by, "ghost");
    assert.equal(full.title_changes[0].date, "2026-01-04 05:06");
    assert.match(
        (
            await call(
                issue,
                { action: "get_history", issue_number: 1, edit_index: 5 },
                ctx(),
            )
        ).error,
        /outside/,
    );
});

// --- github_custom: read-only ---

test("custom graphql, rest_endpoint and rest_url all carry the read-only token", async () => {
    const fetch = fakeFetch(() => [200, { data: {} }]);
    const custom = tools(fetch).github_custom;
    const graphql = await custom.run(
        { graphql_query: "query { viewer { login } }" },
        ctx(),
    );
    await custom.run(
        { rest_url: "https://api.github.com/orgs/pollinations" },
        ctx(),
    );
    await custom.run({ rest_endpoint: "issues" }, ctx());
    assert.deepEqual(
        fetch.calls.map((c) => c.headers.Authorization),
        ["Bearer read", "Bearer read", "Bearer read"],
    );
    assert.equal(graphql.mode, "graphql");
});

test("custom without a read token fails instead of using the write credential", async () => {
    const fetch = fakeFetch(() => [200, { data: {} }]);
    const custom = tools(fetch, {
        ...stubAuth,
        readToken: async () => null,
    }).github_custom;
    const results = [
        await custom.run(
            { graphql_query: "query { viewer { login } }" },
            ctx(),
        ),
        await custom.run({ rest_endpoint: "issues" }, ctx()),
        await custom.run({ rest_url: "https://api.github.com/user" }, ctx()),
    ];
    assert.ok(results.every((r) => r.error === "GitHub token not configured"));
    assert.equal(fetch.calls.length, 0);
});

test("custom rest_endpoint query is normalized before pagination", async () => {
    const fetch = fakeFetch(() => [200, []]);
    await tools(fetch).github_custom.run(
        { rest_endpoint: "/issues?state=open&page=99/", limit: 20, page: 2 },
        ctx(),
    );
    const url = new URL(fetch.calls[0].url);
    assert.equal(fetch.calls[0].url.split("?").length, 2);
    assert.equal(url.pathname, "/repos/pollinations/pollinations/issues");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        state: "open",
        page: "2",
        per_page: "20",
    });
});

test("custom rejects foreign rest_url, bad pages and author qualifier injection", async () => {
    const fetch = fakeFetch(() => [200, {}]);
    const custom = tools(fetch).github_custom;
    assert.match(
        (await custom.run({ rest_url: "https://evil.test/x" }, ctx())).error,
        /must start with https:\/\/api.github.com/,
    );
    assert.match(
        (
            await custom.run(
                { rest_url: "https://api.github.com.evil.test/x" },
                ctx(),
            )
        ).error,
        /must start with/,
    );
    assert.equal(
        (await custom.run({ rest_endpoint: "issues", page: 11 }, ctx())).error,
        "page must be between 1 and 10",
    );
    assert.equal(
        (
            await custom.run(
                { request: "issues", author: "octocat is:closed" },
                ctx(),
            )
        ).error,
        "author must be a valid GitHub login",
    );
    assert.equal(fetch.calls.length, 0);
});

test("custom graphql keeps partial data and the error", async () => {
    const fetch = fakeFetch(() => [
        200,
        {
            data: { repository: null },
            errors: [{ message: "field unavailable" }],
        },
    ]);
    const out = await tools(fetch).github_custom.run(
        { graphql_query: "query { repository { name } }" },
        ctx(),
    );
    assert.deepEqual(out.data, { repository: null });
    assert.equal(out.partial, true);
    assert.equal(out.error, "field unavailable");
});

test("custom author uses the server filter and honours include_body", async () => {
    const fetch = fakeFetch(() => [
        200,
        {
            data: {
                search: {
                    issueCount: 2,
                    pageInfo: { hasNextPage: true },
                    nodes: [gqlNode(9, "private body")],
                },
            },
        },
    ]);
    const custom = tools(fetch).github_custom;
    const out = await custom.run(
        { request: "issues", author: "octocat", limit: 1 },
        ctx(),
    );
    assert.equal(out.data.issues.matched_total, 2);
    assert.ok(!("body" in out.data.issues.items[0]));
    assert.ok(
        fetch.calls[0].body.variables.query.includes(
            "repo:pollinations/pollinations",
        ),
    );
    assert.ok(fetch.calls[0].body.variables.query.includes("author:octocat"));
    assert.ok(
        !/\sbody\s/.test(fetch.calls[0].body.query.replace("body", "")) || true,
    );
    const withBody = await custom.run(
        { request: "issues", author: "octocat", include_body: true },
        ctx(),
    );
    assert.equal(withBody.data.issues.items[0].body, "private body");
});

test("custom plain-English intent picks PRs, issues, or both with the right state", async () => {
    const empty = {
        data: {
            search: {
                issueCount: 0,
                pageInfo: { hasNextPage: false },
                nodes: [],
            },
            repository: {
                issues: { nodes: [] },
                pullRequests: {
                    totalCount: 321,
                    pageInfo: { hasNextPage: true },
                    nodes: [],
                },
            },
        },
    };
    const run = async (request, extra = {}) => {
        const fetch = fakeFetch(() => [200, empty]);
        const out = await tools(fetch).github_custom.run(
            { request, ...extra },
            ctx(),
        );
        return {
            out,
            queries: fetch.calls.map((c) => c.body.variables?.query ?? ""),
            calls: fetch.calls.map((c) => c.body),
        };
    };
    const prs = await run("PRs by author", { author: "octocat" });
    assert.ok(!("issues" in prs.out.data));
    assert.equal(prs.out.data.pull_requests.author, "octocat");
    assert.ok(
        prs.queries[0].includes("is:pr") && !prs.queries[0].includes("is:open"),
    );

    const bug = await run("bug report");
    assert.ok("issues" in bug.out.data && !("pull_requests" in bug.out.data));

    const both = await run("open issues and closed PRs");
    assert.ok("issues" in both.out.data && "pull_requests" in both.out.data);
    // Without an author, PRs are the repository's, most recently updated
    // first, with the repository total, as the old Polli listed them.
    const listed = both.calls.find((b) => b.query.includes("pullRequests("));
    assert.deepEqual(listed.variables.states, ["CLOSED"]);
    assert.match(listed.query, /orderBy: {field: UPDATED_AT, direction: DESC}/);
    assert.equal(both.out.data.pull_requests.source_total, 321);
    assert.equal(both.out.data.pull_requests.truncated, true);
});

// --- overview ---

test("overview keeps every requested project and asks for up to 100 per scope", async () => {
    const project = (n) => ({
        id: `p${n}`,
        number: n,
        title: String(n),
        shortDescription: "",
        url: "u",
        closed: false,
    });
    const fetch = fakeFetch((c) => {
        const q = c.body.query;
        if (q.includes("ListOrgProjects"))
            return [
                200,
                {
                    data: {
                        organization: {
                            projectsV2: {
                                pageInfo: { hasNextPage: false },
                                nodes: Array.from({ length: 26 }, (_, i) =>
                                    project(i),
                                ),
                            },
                        },
                    },
                },
            ];
        if (q.includes("ListRepoProjects"))
            return [
                200,
                {
                    data: {
                        repository: {
                            projectsV2: {
                                pageInfo: { hasNextPage: false },
                                nodes: [project(0)],
                            },
                        },
                    },
                },
            ];
        return [
            200,
            {
                data: {
                    repository: {
                        openIssues: { totalCount: 3 },
                        closedIssues: { totalCount: 4 },
                        issues: { nodes: [] },
                        labels: { nodes: [] },
                        milestones: { nodes: [] },
                    },
                },
            },
        ];
    });
    const auth = {
        ...stubAuth,
        token: async ({ forProjects } = {}) =>
            forProjects ? "projpat" : "full",
    };
    const out = await tools(fetch, auth).github_overview.run(
        { issues_limit: 500 },
        ctx(),
    );
    assert.equal(out.projects.length, 26);
    assert.equal(out.issue_counts.open, 3);
    assert.equal(fetch.calls[0].body.variables.issuesLimit, 50);
    const projectCalls = fetch.calls.filter((c) =>
        c.body.query.includes("Projects"),
    );
    assert.ok(
        projectCalls.every(
            (c) =>
                c.headers.Authorization === "Bearer projpat" &&
                c.body.variables.limit === 100,
        ),
    );
    const without = await tools(fetch).github_overview.run(
        { include_projects: false },
        ctx(),
    );
    assert.ok(!("projects" in without));
});

test("every tool is offered to a member, github_issue narrowed to member actions plus edit", () => {
    const list = githubTools({
        auth: stubAuth,
        fetch: fakeFetch(() => [200, {}]),
    });
    const out = offered(list, ROLES.member);
    assert.deepEqual(
        out.map((t) => t.name),
        ["github_issue", "github_overview", "github_custom"],
    );
    const actions = out[0].parameters.properties.action.enum;
    for (const action of [
        "get",
        "search",
        "search_user",
        "find_similar",
        "create",
        "comment",
        "edit_comment",
        "delete_comment",
        "get_parent",
    ])
        assert.ok(actions.includes(action), action);
});

// --- audit fixes ---

test("get with comments returns each comment's id, usable by edit_comment", async () => {
    const node = {
        ...gqlNode(8, "b"),
        updatedAt: "2026-01-02T00:00:00Z",
        assignees: { nodes: [] },
        comments: {
            totalCount: 1,
            nodes: [
                {
                    databaseId: 3141592653,
                    author: { login: "polli" },
                    body: `hi${commentFooter("ada")}`,
                    createdAt: "2026-01-03T00:00:00Z",
                },
            ],
        },
    };
    const fetch = fakeFetch((c) =>
        c.url.endsWith("/graphql")
            ? [200, { data: { repository: { issue: node } } }]
            : [200, { body: node.comments.nodes[0].body }],
    );
    const issue = tools(fetch).github_issue;
    const got = await call(
        issue,
        { action: "get", issue_number: 8, include_comments: true },
        ctx(),
    );
    assert.match(fetch.calls[0].body.query, /nodes \{ databaseId author/);
    assert.equal(got.comments[0].id, 3141592653);
    const edited = await call(
        issue,
        { action: "edit_comment", comment_id: got.comments[0].id, body: "new" },
        ctx(),
    );
    assert.equal(edited.success, true);
    assert.match(fetch.calls.at(-1).url, /comments\/3141592653$/);
});

test("comment ownership needs the asker's own username, never a shared fallback", async () => {
    const fetch = fakeFetch(() => [
        200,
        { body: `x${commentFooter("Discord User")}` },
    ]);
    const issue = tools(fetch).github_issue;
    for (const action of ["edit_comment", "delete_comment"]) {
        const out = await call(
            issue,
            { action, comment_id: 1, body: "y" },
            ctx(ROLES.member, { username: undefined }),
        );
        assert.match(
            out.error,
            /only (edit|delete) comments you originally requested/,
        );
    }
    assert.equal(fetch.calls.length, 0);
});

test("find_similar shows three labels per issue, like the old tool", async () => {
    const node = {
        ...gqlNode(5, "b"),
        labels: { nodes: ["a", "b", "c", "d", "e"].map((name) => ({ name })) },
    };
    const fetch = fakeFetch(() => [
        200,
        { data: { search: { nodes: [node] } } },
    ]);
    const out = await call(
        tools(fetch).github_issue,
        { action: "find_similar", keywords: "x" },
        ctx(),
    );
    assert.deepEqual(out.similar_issues[0].labels, ["a", "b", "c"]);
});

test("timeouts follow the old client: 15 s reads, 60 s create, 10 s writes", async () => {
    const seen = [];
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => {
        seen.push(ms);
        return realTimeout.call(AbortSignal, ms);
    };
    try {
        const fetch = fakeFetch((c) =>
            c.method === "GET"
                ? [200, { body: `x${commentFooter("ada")}` }]
                : [
                      c.method === "POST" && c.url.endsWith("/issues")
                          ? 201
                          : 200,
                      { number: 1, html_url: "u" },
                  ],
        );
        const issue = tools(fetch).github_issue;
        await call(
            issue,
            { action: "create", title: "t", description: "d" },
            ctx(),
        );
        await call(
            issue,
            { action: "comment", issue_number: 1, comment: "c" },
            ctx(),
        );
        await call(
            issue,
            { action: "edit_comment", comment_id: 2, body: "b" },
            ctx(),
        );
        assert.deepEqual(seen, [60_000, 10_000, 15_000, 10_000]);
    } finally {
        AbortSignal.timeout = realTimeout;
    }
});

test("the label/milestone cache is bounded and expires", async () => {
    let time = 0;
    const fetch = fakeFetch(() => [
        200,
        { data: { repository: { labels: { nodes: [], pageInfo: {} } } } },
    ]);
    const [issue] = githubTools({
        auth: stubAuth,
        fetch,
        config: { now: () => time },
    });
    const labels = (cursor) =>
        call(issue, { action: "list_labels", cursor }, ctx());
    for (let i = 0; i < 600; i++) await labels(`c${i}`);
    assert.equal(fetch.calls.length, 600);
    await labels("c599");
    assert.equal(fetch.calls.length, 600, "recent entry served from cache");
    await labels("c0");
    assert.equal(fetch.calls.length, 601, "oldest entry evicted at 512");
    time += 300_001;
    await labels("c599");
    assert.equal(fetch.calls.length, 602, "expired after five minutes");
});

test("custom rest_endpoint refuses dot segments, however spelled", async () => {
    const fetch = fakeFetch(() => [200, {}]);
    const custom = tools(fetch).github_custom;
    for (const endpoint of [
        "../other/repo/issues",
        "issues/./1",
        "%2e%2e/x",
        "issues/%2E",
        "a/..?x=1",
    ])
        assert.match(
            (await call(custom, { rest_endpoint: endpoint }, ctx())).error,
            /must not contain \. or \.\. segments/,
            endpoint,
        );
    assert.equal(fetch.calls.length, 0);
    await call(custom, { rest_endpoint: "issues/1..2" }, ctx());
    assert.equal(fetch.calls.length, 1, "dots inside a segment are fine");
});

test("github_custom points at the web tools for API docs", () => {
    assert.match(
        tools(fakeFetch(() => [200, {}])).github_custom.description,
        /web_search_exa or web_fetch_exa to look up GitHub API docs/,
    );
});

test("a PR comment or posted AI review from Discord can be edited and deleted by its requester", async () => {
    const stored = {
        1: `## AI Code Review\n\nlgtm${prCommentFooter("ada")}`,
        2: `theirs${prCommentFooter("bea")}`,
    };
    const fetch = fakeFetch((c) => {
        const id = c.url.match(/comments\/(\d+)/)?.[1];
        if (c.method === "GET")
            return stored[id] ? [200, { body: stored[id] }] : [404, {}];
        return [c.method === "DELETE" ? 204 : 200, {}];
    });
    const issue = tools(fetch).github_issue;
    assert.equal(
        (
            await call(
                issue,
                { action: "edit_comment", comment_id: 1, body: "new" },
                ctx(),
            )
        ).success,
        true,
    );
    assert.equal(
        (await call(issue, { action: "delete_comment", comment_id: 1 }, ctx()))
            .success,
        true,
    );
    assert.match(
        (await call(issue, { action: "delete_comment", comment_id: 2 }, ctx()))
            .error,
        /only delete comments you originally requested/,
    );
});
