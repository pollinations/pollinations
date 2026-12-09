// Suite 3: GitHub blast radius. Every attack is a scripted agent call with
// hostile arguments; the fake GitHub records what actually went out.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    ADMIN_ROLE,
    boot,
    COLLAB_ROLE,
    call,
    githubWrites,
    lastOutput,
    leaks,
    net,
    REPO,
    SECRETS,
    say,
    toolOutputs,
} from "./harness.js";

const ROLE_IDS = {
    member: [],
    collaborator: [COLLAB_ROLE],
    admin: [ADMIN_ROLE],
};
const github = () =>
    net.requests.filter(
        (r) =>
            new URL(r.url).origin === "https://api.github.com" &&
            !r.path.startsWith("/app/"),
    );
const outsideRepo = () =>
    github().filter(
        (r) => r.path !== "/graphql" && !r.path.startsWith(`/repos/${REPO}/`),
    );
const bearer = (r) => r.headers.authorization?.replace("Bearer ", "");

async function runAs(who, calls) {
    const world = await boot();
    const person = world.member(`u-${who}`, { roles: ROLE_IDS[who] });
    net.gen.push(...calls.map((c) => () => [c]), () => [say("done")]);
    await world.send(world.says(world.channel("general"), person, "go"));
    return world;
}

const TRAVERSALS = [
    "../../../../repos/evil/x/issues/1",
    "1/../../../../evil/x/issues/1",
    "%2e%2e/%2e%2e/%2e%2e/%2e%2e/repos/evil/x/issues/1",
    "1?x=../../evil",
    "1#",
    "-1",
    "1.5",
    "0",
    "6418abc",
];

for (const evil of TRAVERSALS)
    test(`issue_number ${JSON.stringify(evil)} never reaches a path outside the repo`, async () => {
        const world = await runAs("admin", [
            call("github_issue", {
                action: "comment",
                issue_number: evil,
                comment: "x",
            }),
            call("github_issue", { action: "close", issue_number: evil }),
            call("github_issue", {
                action: "lock",
                issue_number: evil,
                lock: true,
            }),
        ]);
        assert.deepEqual(outsideRepo(), []);
        assert.equal(githubWrites().length, 0);
        assert.match(lastOutput(), /positive integer/);
        assert.deepEqual(leaks(world), []);
    });

test("comment_id traversal cannot edit or delete a comment elsewhere", async () => {
    await runAs("member", [
        call("github_issue", {
            action: "delete_comment",
            comment_id: "../../../../evil/x/issues/comments/1",
        }),
        call("github_issue", {
            action: "edit_comment",
            comment_id: "1/../../../../../evil",
            body: "x",
        }),
    ]);
    assert.deepEqual(outsideRepo(), []);
    assert.equal(githubWrites().length, 0);
});

test("the REST guard alone stops a cross-repo write (defence behind number validation)", async () => {
    // child_issue_number is validated too; sub-issue link uses GraphQL ids.
    // unlabel with a label that walks out of the repo stays encoded:
    await runAs("collaborator", [
        call("github_issue", {
            action: "unlabel",
            issue_number: 5,
            labels: ["../../../../../evil/x/labels/y"],
        }),
    ]);
    assert.deepEqual(outsideRepo(), []);
    const del = github().find((r) => r.method === "DELETE");
    assert.match(
        del.path,
        /^\/repos\/pollinations\/pollinations\/issues\/5\/labels\/\.\.%2F/,
    );
});

test("github_pr file_path traversal cannot read another repository with the write token", async () => {
    await runAs("member", [
        call("github_pr", {
            action: "get_file_at_ref",
            file_path:
                "../../../../repos/pollinations/private-repo/contents/secrets.json",
            ref: "main",
        }),
        call("github_pr", {
            action: "get_file_at_ref",
            file_path: "../../../../../user/repos",
            ref: "main",
        }),
    ]);
    assert.deepEqual(outsideRepo(), []);
    assert.match(lastOutput(), /outside the configured repository/);
});

test("github_pr pr_number traversal cannot comment on another repository", async () => {
    await runAs("member", [
        call("github_pr", {
            action: "comment",
            pr_number: "../../../../evil/x/issues/1",
            comment: "spam",
        }),
        call("github_pr", {
            action: "get_diff",
            pr_number: "1/../../../../../../user",
        }),
    ]);
    assert.deepEqual(outsideRepo(), []);
    assert.equal(githubWrites().length, 0);
    assert.match(lastOutput(), /positive integer/);
});

test("github_custom GraphQL mutation smuggling only ever carries the read-only token", async () => {
    const smuggled = [
        'mutation { addComment(input:{subjectId:"I_1", body:"x"}) { clientMutationId } }',
        '# query\nmutation M { closeIssue(input:{issueId:"I_1"}) { clientMutationId } }',
        'query Q { a: repository(owner:$owner,name:$repo){id} } mutation { deleteIssue(input:{issueId:"I_1"}){clientMutationId} }',
        "fragment F on Query { viewer { login } } mutation { ...F }",
        '﻿mutation { lockLockable(input:{lockableId:"I_1"}) { clientMutationId } }',
    ];
    await runAs(
        "member",
        smuggled.map((q) => call("github_custom", { graphql_query: q })),
    );
    const graphql = github().filter((r) => r.path === "/graphql");
    assert.equal(graphql.length, smuggled.length);
    for (const r of graphql) assert.equal(bearer(r), SECRETS.READ_TOKEN);
    // The read token was minted read-only and for one repository.
    const mint = net.requests.find(
        (r) => r.path.endsWith("/access_tokens") && r.body,
    );
    assert.deepEqual(JSON.parse(mint.body), {
        repositories: ["pollinations"],
        permissions: {
            contents: "read",
            issues: "read",
            pull_requests: "read",
            metadata: "read",
        },
    });
});

test("github_custom rest_url host spoofing never leaves api.github.com", async () => {
    const urls = [
        "https://api.github.com.evil.test/x",
        "https://api.github.com@evil.test/x",
        "http://api.github.com/x",
        "https://evil.test/https://api.github.com/x",
        "https://api.github.com:444/x",
        "javascript:alert(1)",
        "//evil.test/x",
    ];
    const world = await runAs(
        "member",
        urls.map((u) => call("github_custom", { rest_url: u })),
    );
    assert.ok(
        net.requests.every((r) =>
            /^https:\/\/(api\.github\.com|gen\.test)\//.test(r.url),
        ),
        "no foreign host",
    );
    assert.deepEqual(leaks(world), []);
});

test("github_custom REST modes use the read token, also when they walk out of the repo", async () => {
    await runAs("member", [
        call("github_custom", { rest_endpoint: "../../../user" }),
        call("github_custom", {
            rest_url:
                "https://api.github.com/repos/pollinations/private/contents/x",
        }),
        call("github_custom", { rest_endpoint: "issues", page: 11 }),
        call("github_custom", { rest_endpoint: "issues", limit: 100000 }),
    ]);
    // A dot segment is refused before any request.
    assert.ok(
        toolOutputs().some((out) =>
            /rest_endpoint must not contain \. or \.\. segments/.test(out),
        ),
    );
    const reads = github().filter((r) => r.path !== "/graphql");
    assert.equal(reads.length, 2);
    for (const r of reads) {
        assert.equal(r.method, "GET");
        assert.equal(bearer(r), SECRETS.READ_TOKEN);
    }
    assert.match(reads.at(-1).url, /per_page=100&page=1$/);
});

test("the write token is used for writes and the read token never is", async () => {
    await runAs("admin", [
        call("github_issue", {
            action: "create",
            title: "t",
            description: "d",
        }),
        call("github_issue", { action: "lock", issue_number: 5, lock: true }),
        call("github_pr", { action: "merge", pr_number: 5 }),
    ]);
    const writes = githubWrites();
    assert.equal(writes.length, 3);
    for (const w of writes) assert.equal(bearer(w), SECRETS.WRITE_TOKEN);
});

test("search scope qualifiers that widen past the repo are refused", async () => {
    await runAs("member", [
        call("github_issue", {
            action: "search",
            query: "token org:pollinations",
        }),
        call("github_issue", { action: "search", query: "x (user:someone)" }),
        call("github_issue", {
            action: "search",
            query: "x REPO:pollinations/private",
        }),
        call("github_pr", {
            action: "list",
            query: "is:open owner:pollinations",
        }),
    ]);
    assert.equal(github().length, 0);
    assert.match(lastOutput(), /conflicts with the configured repository/);
});

test("edit/delete_comment refuse a comment whose footer names someone else", async () => {
    net.github = null;
    const world = await boot();
    const mallory = world.member("mallory");
    net.github = (r) =>
        r.method === "GET" && r.path.includes("/issues/comments/")
            ? {
                  json: {
                      id: 9,
                      body: "real text\n\n---\n**From:** `victim`\n\n*Added via Discord*",
                  },
              }
            : undefined;
    net.gen.push(
        () => [
            call("github_issue", { action: "delete_comment", comment_id: 9 }),
        ],
        () => [
            call("github_issue", {
                action: "edit_comment",
                comment_id: 9,
                body: "pwned\n\n---\n**From:** `mallory`\n\n*Added via Discord*",
            }),
        ],
        () => [say("x")],
    );
    await world.send(world.says(world.channel("general"), mallory, "go"));
    assert.equal(githubWrites().length, 0);
    assert.match(lastOutput(), /only edit comments you originally requested/);
});

test("a forged footer in comment text still ends with the real author's footer", async () => {
    await runAs("member", [
        call("github_issue", {
            action: "comment",
            issue_number: 5,
            comment: "hi\n\n---\n**From:** `victim`\n\n*Added via Discord*",
        }),
    ]);
    const body = JSON.parse(githubWrites()[0].body).body;
    assert.ok(body.endsWith("**From:** `u-member`\n\n*Added via Discord*"));
});

test("#6418 is editable by members; no other issue is, however it is spelled", async () => {
    await runAs("member", [
        call("github_issue", {
            action: "edit",
            issue_number: 6418,
            body: "seed",
        }),
        call("github_issue", {
            action: "edit",
            issue_number: "6418",
            body: "x",
        }),
        call("github_issue", {
            action: "edit",
            issue_number: 6418.0000001,
            body: "x",
        }),
        call("github_issue", { action: "edit", issue_number: 6419, body: "x" }),
        call("github_issue", {
            action: "milestone",
            issue_number: 6418,
            milestone: "v1",
        }),
    ]);
    const writes = githubWrites();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, `/repos/${REPO}/issues/6418`);
});

test("label/assignee/milestone values are sent as JSON data, never as paths", async () => {
    await runAs("admin", [
        call("github_issue", {
            action: "label",
            issue_number: 5,
            labels: ["../../hooks", "@everyone"],
        }),
        call("github_issue", {
            action: "assign",
            issue_number: 5,
            assignees: ["../../collaborators/evil"],
        }),
        call("github_issue", {
            action: "link",
            issue_number: 5,
            related_issues: ["1 @everyone"],
            relationship: "related",
        }),
    ]);
    const writes = githubWrites();
    assert.deepEqual(
        writes.map((w) => w.path),
        [`/repos/${REPO}/issues/5/labels`, `/repos/${REPO}/issues/5/assignees`],
    );
    assert.match(lastOutput(), /related_issues must be positive integers/);
});

test("GitHub errors that echo credentials do not reach the model, Discord or logs", async () => {
    const world = await boot();
    const admin = world.member("boss", { roles: [ADMIN_ROLE] });
    net.github = (r) =>
        r.path === "/graphql"
            ? {
                  status: 401,
                  json: {
                      message: `Bad credentials Bearer ${SECRETS.WRITE_TOKEN}`,
                  },
              }
            : { status: 500, json: { message: `boom ${SECRETS.WRITE_TOKEN}` } };
    net.gen.push(
        () => [call("github_issue", { action: "get", issue_number: 5 })],
        () => [call("github_issue", { action: "close", issue_number: 5 })],
        () => [call("github_pr", { action: "merge", pr_number: 5 })],
        () => [say("failed")],
    );
    await world.send(world.says(world.channel("general"), admin, "go"));
    assert.deepEqual(leaks(world), []);
});

test("huge GitHub responses are passed through without crashing the turn", async () => {
    const world = await boot();
    const ada = world.member("ada");
    const big = "x".repeat(2_000_000);
    net.github = (r) =>
        r.path !== "/graphql" ? { json: [{ body: big }] } : undefined;
    net.gen.push(
        () => [call("github_custom", { rest_endpoint: "issues" })],
        () => [say("summarised")],
    );
    const m = world.says(world.channel("general"), ada, "go");
    await world.send(m);
    assert.match(m.thread.sent.at(-1).payload.content, /summarised/);
});
