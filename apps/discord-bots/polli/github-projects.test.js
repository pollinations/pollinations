import assert from "node:assert/strict";
import test from "node:test";
import { projectTools } from "./github-projects.js";
import { execute, offered, ROLES } from "./tools.js";

const json = (body) => new Response(JSON.stringify(body), { status: 200 });
const ADMIN_ACTIONS = ["add", "remove", "set_status", "set_field"];

// `routes(query, variables, token)` returns a GraphQL result body.
function setup(routes = () => ({ data: {} }), authImpl) {
    const calls = [];
    const fetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const token = init.headers.Authorization.slice(7);
        calls.push({ ...body, token });
        return json(await routes(body.query, body.variables, token));
    };
    const [tool] = projectTools({
        auth: authImpl ?? {
            token: async ({ forProjects } = {}) =>
                forProjects ? "proj" : "plain",
        },
        fetch,
    });
    return {
        calls,
        tool,
        call: (args, role = ROLES.admin) => tool.run(args, { role }),
    };
}

const board = {
    id: "P1",
    fields: {
        nodes: [
            {
                id: "F_status",
                name: "Status",
                options: [
                    { id: "o1", name: "Todo" },
                    { id: "o2", name: "In Progress" },
                ],
            },
            { id: "F_note", name: "Note", dataType: "TEXT" },
        ],
    },
    items: { nodes: [{ id: "I1", content: { number: 7 } }, null] },
};
const boardRoutes = (query) =>
    query.includes("mutation")
        ? {
              data: {
                  updateProjectV2ItemFieldValue: {
                      projectV2Item: { id: "I1" },
                  },
              },
          }
        : { data: { organization: { projectV2: board } } };

test("members are offered only the read actions; admins all eight", () => {
    const { tool } = setup();
    const enumFor = (role) =>
        offered([tool], role)[0].parameters.properties.action.enum;
    assert.deepEqual(enumFor(ROLES.member), [
        "list",
        "view",
        "list_items",
        "get_item",
    ]);
    assert.deepEqual(enumFor(ROLES.collaborator), [
        "list",
        "view",
        "list_items",
        "get_item",
    ]);
    assert.deepEqual(enumFor(ROLES.admin), [
        "list",
        "view",
        "list_items",
        "get_item",
        ...ADMIN_ACTIONS,
    ]);
});

test("admin actions are refused for non-admins at dispatch and in the handler, with no request", async () => {
    const { calls, tool } = setup();
    for (const action of ADMIN_ACTIONS) {
        const out = JSON.parse(
            await execute(
                [tool],
                {
                    name: "github_project",
                    arguments: JSON.stringify({
                        action,
                        project_number: 1,
                        issue_number: 7,
                        status: "Todo",
                    }),
                },
                { role: ROLES.collaborator },
            ),
        );
        assert.match(out.error, /not available/, action);
        const direct = await tool.run(
            { action, project_number: 1, issue_number: 7, status: "Todo" },
            { role: ROLES.member },
        );
        assert.match(direct.error, /requires admin permissions/, action);
    }
    assert.equal(calls.length, 0);
});

test("project requests use the project token, never the plain one", async () => {
    const { calls, call } = setup(() => ({
        data: { organization: null, repository: null },
    }));
    await call({ action: "list" }, ROLES.member);
    assert.ok(calls.length > 0);
    assert.ok(calls.every((c) => c.token === "proj"));
});

test("without a project token the error names GITHUB_PROJECT_PAT", async () => {
    const { call } = setup(undefined, {
        token: async ({ forProjects } = {}) => (forProjects ? null : "plain"),
    });
    const out = await call({ action: "view", project_number: 1 }, ROLES.member);
    assert.match(out.error, /GITHUB_PROJECT_PAT/);
    assert.equal(out.not_found, true);
});

test("non-list actions need project_number; unknown action lists valid ones", async () => {
    const { call } = setup();
    assert.match(
        (await call({ action: "view" })).error,
        /project_number required for 'view'/,
    );
    assert.match(
        (await call({ action: "nuke", project_number: 1 })).error,
        /Unknown action: nuke/,
    );
    assert.match(
        (await call({ action: "get_item", project_number: 1 })).error,
        /issue_number required/,
    );
});

test("list merges org and repo projects without duplicates and reports truncation", async () => {
    const p = (number, title) => ({
        id: `id${number}`,
        number,
        title,
        shortDescription: null,
        url: "u",
        closed: false,
    });
    const { call } = setup((query) =>
        query.includes("organization")
            ? {
                  data: {
                      organization: {
                          projectsV2: {
                              pageInfo: { hasNextPage: false },
                              nodes: [p(1, "Org"), p(2, "Both")],
                          },
                      },
                  },
              }
            : {
                  data: {
                      repository: {
                          projectsV2: {
                              pageInfo: { hasNextPage: true },
                              nodes: [p(2, "Both"), p(3, "Repo")],
                          },
                      },
                  },
              },
    );
    const out = await call({ action: "list", limit: 2 }, ROLES.member);
    assert.deepEqual(
        out.projects.map((x) => [x.number, x.level]),
        [
            [1, "organization"],
            [2, "organization"],
            [3, "repository"],
        ],
    );
    assert.equal(out.truncated, true);
    assert.equal(out.projects[0].description, "");
});

test("an exact-limit list across complete scopes is not truncated; empty list explains", async () => {
    const mk = (key, number) => ({
        data: {
            [key]: {
                projectsV2: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                        {
                            id: "i",
                            number,
                            title: "t",
                            shortDescription: "",
                            url: "u",
                            closed: false,
                        },
                    ],
                },
            },
        },
    });
    const { call } = setup((query) =>
        query.includes("organization")
            ? mk("organization", 1)
            : mk("repository", 2),
    );
    const out = await call({ action: "list", limit: 1 });
    assert.equal(out.count, 2);
    assert.equal(out.truncated, false);
    const none = await setup(() => ({
        data: { organization: null, repository: null },
    })).call({ action: "list" });
    assert.equal(none.count, 0);
    assert.match(none.message, /GITHUB_PROJECT_PAT/);
});

test("view returns status options and falls back to the repository scope", async () => {
    const { call } = setup((query) =>
        query.includes("organization")
            ? { data: { organization: { projectV2: null } } }
            : {
                  data: {
                      repository: {
                          projectV2: {
                              title: "T",
                              shortDescription: null,
                              url: "u",
                              closed: false,
                              fields: {
                                  nodes: [
                                      {
                                          id: "f",
                                          name: "Status",
                                          options: [
                                              {
                                                  id: "o",
                                                  name: "Todo",
                                                  color: "RED",
                                              },
                                          ],
                                      },
                                  ],
                              },
                          },
                      },
                  },
              },
    );
    const out = await call({ action: "view", project_number: 3 }, ROLES.member);
    assert.deepEqual(out.status_options, [{ name: "Todo", color: "RED" }]);
    assert.equal(out.description, "");
    const missing = await setup(() => ({
        data: {
            organization: { projectV2: null },
            repository: { projectV2: null },
        },
    })).call({ action: "view", project_number: 3 });
    assert.equal(missing.error, "Project #3 not found");
    assert.equal(missing.not_found, true);
});

const items = {
    data: {
        organization: {
            projectV2: {
                title: "Board",
                items: {
                    nodes: [
                        {
                            id: "a",
                            content: {
                                number: 1,
                                title: "I",
                                state: "OPEN",
                                url: "u",
                                labels: { nodes: [{ name: "bug" }] },
                            },
                            fieldValues: {
                                nodes: [
                                    { name: "Todo", field: { name: "Status" } },
                                    { text: "x", field: { name: "Note" } },
                                ],
                            },
                        },
                        {
                            id: "b",
                            content: {
                                number: 2,
                                title: "P",
                                state: "MERGED",
                                url: "u",
                            },
                            fieldValues: {
                                nodes: [
                                    { name: "Done", field: { name: "Status" } },
                                ],
                            },
                        },
                        { id: "c", content: null, fieldValues: { nodes: [] } },
                    ],
                },
            },
        },
    },
};

test("list_items types issues vs PRs, reads Status, filters by status", async () => {
    const { calls, call } = setup(() => items);
    const all = await call(
        { action: "list_items", project_number: 1 },
        ROLES.member,
    );
    assert.deepEqual(
        all.items.map((i) => [i.number, i.type, i.status, i.state]),
        [
            [1, "issue", "Todo", "open"],
            [2, "pr", "Done", "merged"],
        ],
    );
    assert.deepEqual(all.items[0].labels, ["bug"]);
    assert.equal(calls[0].variables.limit, 50);
    const done = await call(
        { action: "list_items", project_number: 1, status: "Done" },
        ROLES.member,
    );
    assert.deepEqual(
        done.items.map((i) => i.number),
        [2],
    );
    assert.equal(done.filter, "Done");
});

test("get_item finds one item or says it is missing", async () => {
    const { calls, call } = setup(() => items);
    assert.equal(
        (
            await call(
                { action: "get_item", project_number: 1, issue_number: 2 },
                ROLES.member,
            )
        ).item.title,
        "P",
    );
    assert.equal(
        (
            await call(
                { action: "get_item", project_number: 1, issue_number: 9 },
                ROLES.member,
            )
        ).error,
        "Issue #9 not found in project #1",
    );
    assert.equal(calls[0].variables.limit, 100);
});

test("add resolves an issue, falling back to a PR, and adds it by node id", async () => {
    const { calls, call } = setup((query, variables) => {
        if (query.includes("GetProjectId"))
            return {
                data: { organization: { projectV2: { id: "P1", title: "t" } } },
            };
        if (query.includes("issue("))
            return { data: { repository: { issue: null } }, error: undefined };
        if (query.includes("pullRequest("))
            return { data: { repository: { pullRequest: { id: "PR1" } } } };
        return { data: { addProjectV2ItemById: { item: { id: "I" } } } };
    });
    const out = await call({
        action: "add",
        project_number: 1,
        issue_number: 12,
    });
    assert.deepEqual(
        [out.success, out.type, out.message],
        [true, "pr", "Added PR #12 to project #1"],
    );
    assert.equal(calls.at(-1).variables.contentId, "PR1");
    assert.equal(
        (await call({ action: "add", project_number: 1 })).error,
        "issue_number (or PR number) required for 'add' action",
    );
});

test("add reports unknown project and unknown content", async () => {
    const none = setup(() => ({ data: { organization: { projectV2: null } } }));
    assert.deepEqual(
        await none.call({ action: "add", project_number: 9, issue_number: 1 }),
        { success: false, error: "Project #9 not found or not accessible" },
    );
    const noContent = setup((query) =>
        query.includes("GetProjectId")
            ? { data: { organization: { projectV2: { id: "P" } } } }
            : { data: { repository: { issue: null, pullRequest: null } } },
    );
    assert.deepEqual(
        await noContent.call({
            action: "add",
            project_number: 1,
            issue_number: 1,
        }),
        { success: false, error: "Issue/PR #1 not found" },
    );
});

test("remove deletes the matching item and reports a missing one", async () => {
    const { calls, call } = setup((query) =>
        query.includes("mutation")
            ? { data: { deleteProjectV2Item: { deletedItemId: "I1" } } }
            : { data: { organization: { projectV2: board } } },
    );
    assert.equal(
        (await call({ action: "remove", project_number: 1, issue_number: 7 }))
            .message,
        "Removed #7 from project #1",
    );
    assert.deepEqual(calls.at(-1).variables, { projectId: "P1", itemId: "I1" });
    assert.equal(
        (await call({ action: "remove", project_number: 1, issue_number: 8 }))
            .error,
        "Issue #8 not in project #1",
    );
});

test("set_status matches the option case-insensitively and lists choices on a miss", async () => {
    const { calls, call } = setup(boardRoutes);
    const ok = await call({
        action: "set_status",
        project_number: 1,
        issue_number: 7,
        status: "in progress",
    });
    assert.equal(ok.message, "Set #7 status to 'in progress'");
    assert.deepEqual(calls.at(-1).variables, {
        projectId: "P1",
        itemId: "I1",
        fieldId: "F_status",
        optionId: "o2",
    });
    const bad = await call({
        action: "set_status",
        project_number: 1,
        issue_number: 7,
        status: "Nope",
    });
    assert.equal(
        bad.error,
        "Status 'Nope' not found. Available: Todo, In Progress",
    );
    const missing = await call({
        action: "set_status",
        project_number: 1,
        issue_number: 99,
        status: "Todo",
    });
    assert.equal(missing.error, "Issue #99 not in project #1. Add it first.");
    assert.equal(
        (
            await call({
                action: "set_status",
                project_number: 1,
                issue_number: 7,
            })
        ).error,
        "issue_number and status required for 'set_status' action",
    );
});

test("set_field writes text fields, routes Status to set_status, and lists fields on a miss", async () => {
    const { calls, call } = setup(boardRoutes);
    const text = await call({
        action: "set_field",
        project_number: 1,
        issue_number: 7,
        field_name: "note",
        field_value: "hello",
    });
    assert.equal(text.message, "Set note='hello' on #7");
    assert.deepEqual(calls.at(-1).variables, {
        projectId: "P1",
        itemId: "I1",
        fieldId: "F_note",
        text: "hello",
    });
    const status = await call({
        action: "set_field",
        project_number: 1,
        issue_number: 7,
        field_name: "STATUS",
        field_value: "Todo",
    });
    assert.equal(status.message, "Set #7 status to 'Todo'");
    assert.equal(calls.at(-1).variables.optionId, "o1");
    const bad = await call({
        action: "set_field",
        project_number: 1,
        issue_number: 7,
        field_name: "Nope",
        field_value: "x",
    });
    assert.equal(bad.error, "Field 'Nope' not found. Available: Status, Note");
    const noOption = await setup((q) => boardRoutes(q)).call({
        action: "set_field",
        project_number: 1,
        issue_number: 7,
        field_name: "Status",
        field_value: "x",
    });
    assert.match(noOption.error, /^Status 'x' not found/);
});

test("GraphQL errors surface as the error text", async () => {
    const { call } = setup(() => ({
        errors: [{ message: "boom" }, { message: "bang" }],
        data: null,
    }));
    assert.deepEqual(
        await call({ action: "remove", project_number: 1, issue_number: 1 }),
        { success: false, error: "boom; bang" },
    );
});
