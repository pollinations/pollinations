import assert from "node:assert/strict";
import test from "node:test";
import {
    ADMIN_ROLE_IDS,
    COLLABORATOR_ROLE_IDS,
    converse,
    execute,
    offered,
    ROLES,
    roleOf,
    sharedRole,
} from "./tools.js";

const member = (...ids) => ({ roles: { cache: new Set(ids) } });

const issue = {
    name: "github_issue",
    description: "Issues",
    parameters: {
        type: "object",
        properties: { action: { type: "string", enum: [] } },
    },
    actions: { get: ROLES.member, close: ROLES.collaborator, edit: ROLES.admin },
    run: async (args, ctx) => ({ did: args.action, as: ctx.userId }),
};
const adminOnly = {
    name: "project",
    description: "Projects",
    parameters: { type: "object", properties: {} },
    minRole: ROLES.admin,
    run: async () => "ok",
};

test("the highest Discord role decides the tier", () => {
    assert.equal(roleOf(member()), ROLES.member);
    assert.equal(roleOf(member(COLLABORATOR_ROLE_IDS[0])), ROLES.collaborator);
    assert.equal(
        roleOf(member(COLLABORATOR_ROLE_IDS[0], ADMIN_ROLE_IDS[1])),
        ROLES.admin,
    );
    assert.equal(roleOf(undefined), ROLES.member);
});

test("a role is offered only the tools and actions it may use", () => {
    const actions = (role) =>
        offered([issue, adminOnly], role).map((tool) => [
            tool.name,
            tool.parameters.properties.action?.enum,
        ]);
    assert.deepEqual(actions(ROLES.member), [["github_issue", ["get"]]]);
    assert.deepEqual(actions(ROLES.collaborator), [
        ["github_issue", ["get", "close"]],
    ]);
    assert.deepEqual(actions(ROLES.admin), [
        ["github_issue", ["get", "close", "edit"]],
        ["project", undefined],
    ]);
    // Filtering one role's schema never edits the shared definition.
    assert.deepEqual(issue.parameters.properties.action.enum, []);
});

test("an action the role was not offered is refused at dispatch", async () => {
    const call = (name, args) => ({ name, arguments: JSON.stringify(args) });
    const ctx = { role: ROLES.member, userId: "7" };
    assert.deepEqual(
        JSON.parse(await execute([issue], call("github_issue", { action: "edit" }), ctx)),
        { error: "edit is not available to this user" },
    );
    assert.deepEqual(
        JSON.parse(await execute([adminOnly], call("project", {}), ctx)),
        { error: "project is not available to this user" },
    );
    // The asker comes from the gateway event, never from the arguments.
    assert.deepEqual(
        JSON.parse(
            await execute(
                [issue],
                call("github_issue", { action: "get", userId: "someone-else" }),
                ctx,
            ),
        ),
        { did: "get", as: "7" },
    );
    assert.match(
        await execute([issue], call("nope", {}), ctx),
        /Unknown tool nope/,
    );
});

test("a batch from several people is answered with member rights", () => {
    assert.equal(sharedRole([ROLES.admin]), ROLES.admin);
    assert.equal(sharedRole([ROLES.admin, ROLES.admin]), ROLES.member);
    assert.equal(sharedRole([]), ROLES.member);
});

test("the agent's calls run here and are replayed until it answers", async () => {
    const seen = [];
    const ask = async (input, tools) => {
        seen.push({ items: input.length, tools: tools.map((t) => t.name) });
        return input.at(-1).type === "function_call_output"
            ? [{ type: "message", content: [{ type: "output_text", text: "Closed it." }] }]
            : [
                  {
                      type: "function_call",
                      call_id: "c1",
                      name: "github_issue",
                      arguments: '{"action":"close"}',
                  },
              ];
    };
    const { text: answer, calls: made } = await converse({
        ask,
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: "close it" },
                    { type: "image_url", image_url: { url: "https://cdn/a.png" } },
                ],
            },
        ],
        tools: [issue],
        ctx: { role: ROLES.collaborator, userId: "9" },
    });
    assert.equal(answer, "Closed it.");
    assert.equal(made.length, 1);
    assert.deepEqual(seen, [
        { items: 1, tools: ["github_issue"] },
        { items: 3, tools: ["github_issue"] },
    ]);
});

test("an agent that never stops calling tools is cut off", async () => {
    const ask = async () => [
        { type: "function_call", call_id: "c", name: "github_issue", arguments: '{"action":"get"}' },
    ];
    await assert.rejects(
        converse({
            ask,
            messages: [{ role: "user", content: "x" }],
            tools: [issue],
            ctx: { role: ROLES.member },
            maxRounds: 2,
        }),
        /No answer after 2 tool rounds/,
    );
});

const call = (name, args, id = "c1") => ({
    type: "function_call",
    call_id: id,
    name,
    arguments: JSON.stringify(args),
});
const say = (text) => [
    { type: "message", content: [{ type: "output_text", text }] },
];

test("[admin] and [collaborator] description lines are shown only to roles that may use them", () => {
    const tool = {
        ...issue,
        description: "Issues\n- get\n- close [collaborator]\n- edit [admin]",
    };
    const text = (role) => offered([tool], role)[0].description;
    assert.equal(text(ROLES.member), "Issues\n- get");
    assert.equal(text(ROLES.collaborator), "Issues\n- get\n- close [collaborator]");
    assert.equal(text(ROLES.admin), tool.description);
});

test("a message that arrives mid-turn joins the next round, and a second author drops the role", async () => {
    const ctx = { role: ROLES.admin, userId: "1" };
    const rounds = [];
    let queued = [{ role: "user", content: "also: lock #5" }];
    const answer = await converse({
        ask: async (input, offer) => {
            rounds.push({
                offer: offer.map((t) => t.name),
                last: input.at(-1),
            });
            return rounds.length === 1 ? [call("project", {})] : say("done");
        },
        messages: [{ role: "user", content: "hi" }],
        tools: [adminOnly],
        ctx,
        ingest: async ({ hadCalls }) => {
            const taken = queued;
            queued = [];
            if (taken.length) ctx.role = ROLES.member; // another author joined
            assert.equal(typeof hadCalls, "boolean");
            return taken;
        },
    });
    assert.equal(answer.text, "done");
    // The ingest before round 1 saw the new message and made the turn read-only.
    assert.deepEqual(rounds[0].offer, []);
    assert.equal(rounds[0].last.content, "also: lock #5");
});

test("the loop guard can block a repeated call and add guidance", async () => {
    const seen = [];
    const guard = {
        nudge: (calls) => (calls.length ? "STOP AND RE-PLAN" : null),
        blocked: () => "repeat of a failed call",
        finish: (calls, results) => seen.push([calls.length, results.length]),
    };
    let n = 0;
    const result = await converse({
        ask: async (input) => {
            if (n++ === 0) return [call("project", {})];
            assert.ok(input.some((i) => i.role === "system" && i.content === "STOP AND RE-PLAN"));
            assert.deepEqual(
                JSON.parse(input.at(-1).output),
                { error: "repeat of a failed call" },
            );
            return say("ok");
        },
        messages: [{ role: "user", content: "x" }],
        tools: [adminOnly],
        ctx: { role: ROLES.admin },
        guard,
    });
    assert.deepEqual(seen, [[1, 1]]);
    assert.equal(result.outputs.length, 1);
});

test("earlier evidence is replayed ahead of the turn and onRound sees the round's output", async () => {
    let first;
    let hook;
    await converse({
        ask: async (input) => {
            first ??= [...input];
            return input.length > 3 ? say("a") : [call("project", {})];
        },
        messages: [{ role: "user", content: "x" }],
        tools: [adminOnly],
        ctx: { role: ROLES.admin },
        replay: [{ type: "function_call_output", call_id: "old", output: "kept" }],
        onRound: (output) => {
            hook = output[0].name;
        },
    });
    assert.equal(first.at(-1).call_id, "old");
    assert.equal(hook, "project");
});

test("execute cuts a huge tool result", async () => {
    const big = { name: "big", description: "", parameters: {}, run: () => "x".repeat(200_000) };
    const out = await execute([big], { name: "big", arguments: "{}" }, { role: 0 });
    assert.ok(out.length < 61_000);
    assert.match(out, /truncated/);
});
