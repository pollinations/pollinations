import assert from "node:assert/strict";
import test from "node:test";
import { BLOCKED_REPEAT_ERROR, loopGuard } from "./evidence.js";
import {
    ADMIN_ROLE_IDS,
    answerText,
    COLLABORATOR_ROLE_IDS,
    converse,
    execute,
    offered,
    ROLES,
    ROUND_CAP_NOTE,
    readCache,
    roleOf,
    SHARED_READ_ONLY_ERROR,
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
    actions: {
        get: ROLES.member,
        close: ROLES.collaborator,
        edit: ROLES.admin,
    },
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
        JSON.parse(
            await execute(
                [issue],
                call("github_issue", { action: "edit" }),
                ctx,
            ),
        ),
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
            ? [
                  {
                      type: "message",
                      content: [{ type: "output_text", text: "Closed it." }],
                  },
              ]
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
                    {
                        type: "image_url",
                        image_url: { url: "https://cdn/a.png" },
                    },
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

test("an agent that never stops calling tools is cut off with an empty answer", async () => {
    let asks = 0;
    const ask = async () => [
        {
            type: "function_call",
            call_id: "c",
            name: "github_issue",
            arguments: '{"action":"get"}',
        },
    ];
    const result = await converse({
        ask: (...args) => {
            asks++;
            return ask(...args);
        },
        messages: [{ role: "user", content: "x" }],
        tools: [issue],
        ctx: { role: ROLES.member },
        maxRounds: 2,
    });
    // The caller's empty-answer retry takes it from here.
    assert.equal(result.text, "");
    assert.equal(asks, 3);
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
    assert.equal(
        text(ROLES.collaborator),
        "Issues\n- get\n- close [collaborator]",
    );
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
            assert.ok(
                input.some(
                    (i) =>
                        i.role === "system" && i.content === "STOP AND RE-PLAN",
                ),
            );
            assert.deepEqual(JSON.parse(input.at(-1).output), {
                error: "repeat of a failed call",
            });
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
        replay: [
            { type: "function_call_output", call_id: "old", output: "kept" },
        ],
        onRound: (output) => {
            hook = output[0].name;
        },
    });
    assert.equal(first.at(-1).call_id, "old");
    assert.equal(hook, "project");
});

test("execute cuts a huge tool result", async () => {
    const big = {
        name: "big",
        description: "",
        parameters: {},
        run: () => "x".repeat(200_000),
    };
    const out = await execute(
        [big],
        { name: "big", arguments: "{}" },
        { role: 0 },
    );
    assert.ok(out.length < 61_000);
    assert.match(out, /truncated/);
});

const subscribe = {
    name: "subscribe_issue",
    description: "Subscribe",
    parameters: { type: "object", properties: {} },
    run: async () => "subscribed",
};
const writer = {
    ...issue,
    name: "github_issue",
    actions: {
        get: ROLES.member,
        comment: ROLES.member,
        close: ROLES.collaborator,
    },
};

test("a shared (public scope) turn refuses every write, whatever the role", async () => {
    const ctx = { role: ROLES.admin, scope: "public", userId: "1" };
    for (const [tool, args] of [
        [writer, { action: "comment" }],
        [writer, { action: "close" }],
        [subscribe, {}],
    ])
        assert.deepEqual(
            JSON.parse(
                await execute(
                    [tool],
                    { name: tool.name, arguments: JSON.stringify(args) },
                    ctx,
                ),
            ),
            { error: SHARED_READ_ONLY_ERROR },
        );
    assert.deepEqual(
        JSON.parse(
            await execute(
                [writer],
                { name: "github_issue", arguments: '{"action":"get"}' },
                ctx,
            ),
        ),
        { did: "get", as: "1" },
    );
    // The schema agrees with the gate.
    const tools = offered([writer, subscribe], ROLES.admin, "public");
    assert.deepEqual(
        tools.map((t) => [t.name, t.parameters.properties.action?.enum]),
        [["github_issue", ["get"]]],
    );
});

test("description lines naming an action the role lacks are dropped, however they are tagged", () => {
    const tool = {
        ...writer,
        actions: { get: 0, merge: 2, close: 2, reopen: 2 },
        description:
            "PRs\n- get: Get\n- merge: Merge [admin, confirm]\n- close/reopen: (n) [admin, confirm for close]\nOther [admin, note]",
    };
    assert.equal(
        offered([tool], ROLES.member)[0].description,
        "PRs\n- get: Get",
    );
    assert.equal(offered([tool], ROLES.admin)[0].description, tool.description);
});

test("a call without an action names the actions this user may use", async () => {
    const out = await execute(
        [writer],
        { name: "github_issue", arguments: "{}" },
        { role: ROLES.member },
    );
    assert.deepEqual(JSON.parse(out), {
        error: "action is required: one of get, comment",
    });
});

test("a repeated read is answered from the cache for a minute; a write empties it", async () => {
    let now = 0;
    const cache = readCache(60_000, () => now);
    let runs = 0;
    const counter = {
        ...writer,
        run: async (args) => ({ n: ++runs, did: args.action }),
    };
    const ctx = { role: ROLES.member, userId: "1", channelId: "c" };
    const get = { name: "github_issue", arguments: '{"action":"get"}' };
    assert.equal(
        await execute([counter], get, ctx, cache),
        await execute([counter], get, ctx, cache),
    );
    assert.equal(runs, 1);
    // Another person, or another scope, never shares the entry.
    await execute([counter], get, { ...ctx, userId: "2" }, cache);
    await execute([counter], get, { ...ctx, scope: "public" }, cache);
    assert.equal(runs, 3);
    await execute(
        [counter],
        { name: "github_issue", arguments: '{"action":"comment"}' },
        ctx,
        cache,
    );
    await execute([counter], get, ctx, cache);
    assert.equal(runs, 5);
    now = 61_000;
    await execute([counter], get, { ...ctx, userId: "2" }, cache);
    assert.equal(runs, 6);
});

test("hosted calls are not run here: they are replayed, recorded and their images kept", async () => {
    const image = "https://media.pollinations.ai/abc";
    const hostedCall = {
        type: "function_call",
        id: "fc_1",
        call_id: "h1",
        name: "mcp__visuals__renderChart",
        arguments: "{}",
        status: "completed",
    };
    const hostedOut = {
        type: "function_call_output",
        id: "fco_1",
        call_id: "h1",
        output: [
            {
                type: "input_text",
                text: JSON.stringify({
                    content: [
                        {
                            type: "resource_link",
                            uri: image,
                            name: "c",
                            mimeType: "image/png",
                        },
                        { type: "text", text: "rendered" },
                    ],
                }),
            },
        ],
        status: "completed",
    };
    const asked = [];
    const result = await converse({
        ask: async (input) => {
            asked.push(structuredClone(input));
            return asked.length === 1
                ? [
                      ...say("Charting."),
                      hostedCall,
                      hostedOut,
                      call("project", {}, "c9"),
                  ]
                : say("Here it is.");
        },
        messages: [{ role: "system", content: "sys" }],
        current: [{ role: "user", content: "chart it" }],
        tools: [adminOnly],
        ctx: { role: ROLES.admin },
        replay: [
            { type: "function_call_output", call_id: "old", output: "kept" },
        ],
    });
    // The request being answered comes after the replayed evidence.
    assert.equal(asked[0].at(-1).content, "chart it");
    assert.equal(asked[0].at(-2).call_id, "old");
    // Round two sees the interim text, the hosted call and result, then the bot's call and result.
    assert.deepEqual(
        asked[1].slice(-5).map((i) => i.type),
        [
            "message",
            "function_call",
            "function_call_output",
            "function_call",
            "function_call_output",
        ],
    );
    assert.equal(asked[1].at(-1).output, "ok");
    assert.equal(result.text, "Here it is.");
    assert.deepEqual(result.images, [image]);
    assert.deepEqual(
        result.calls.map((c) => c.name),
        ["mcp__visuals__renderChart", "project"],
    );
    assert.deepEqual(result.outputs, ["rendered", "ok"]);
});

test("at the round cap the agent is asked once more without tools, and that answer is kept", async () => {
    const offers = [];
    const result = await converse({
        ask: async (input, tools) => {
            offers.push(tools.length);
            if (!tools.length)
                assert.equal(input.at(-1).content, ROUND_CAP_NOTE);
            return tools.length
                ? [call("project", {}, `c${offers.length}`)]
                : say("Best I have.");
        },
        messages: [{ role: "user", content: "x" }],
        tools: [adminOnly],
        ctx: { role: ROLES.admin },
        maxRounds: 2,
    });
    assert.deepEqual(offers, [1, 1, 0]);
    assert.equal(result.text, "Best I have.");
});

const hostedPair = (id, name, args, result) => [
    {
        type: "function_call",
        call_id: id,
        name,
        arguments: JSON.stringify(args),
    },
    {
        type: "function_call_output",
        call_id: id,
        output: JSON.stringify(result),
    },
];

test("the answer is only the text after the last tool call; earlier text goes to onRound", async () => {
    const working = [];
    const result = await converse({
        ask: async () => [
            ...say("Let me look."),
            ...hostedPair(
                "h1",
                "mcp__repo__grep",
                { query: "x" },
                {
                    content: [{ type: "text", text: "hit" }],
                },
            ),
            ...say("Found it."),
        ],
        messages: [{ role: "user", content: "x" }],
        tools: [],
        ctx: { role: ROLES.member },
        onRound: (items) => working.push(answerText(items)),
    });
    assert.equal(result.text, "Found it.");
    assert.deepEqual(working, ["Let me look."]);
});

test("hosted calls feed the loop guard: repeats are nudged and a repeated failure is noted", async () => {
    const failed = { content: [{ type: "text", text: "boom" }], isError: true };
    const ok = { content: [{ type: "text", text: "hit" }] };
    let round = 0;
    let seen;
    await converse({
        ask: async (input) => {
            round++;
            if (round === 1)
                return [
                    ...hostedPair(
                        "a",
                        "mcp__github__get_issue",
                        { issue_number: 9 },
                        failed,
                    ),
                    ...hostedPair("b", "mcp__repo__grep", { query: "q1" }, ok),
                    ...hostedPair("c", "mcp__repo__grep", { query: "q2" }, ok),
                    ...hostedPair("d", "mcp__repo__grep", { query: "q3" }, ok),
                    ...hostedPair(
                        "e",
                        "mcp__github__get_issue",
                        { issue_number: 9 },
                        failed,
                    ),
                    call("project", {}, "p1"),
                ];
            seen = input
                .filter((i) => i.role === "system")
                .map((i) => i.content);
            return say("done");
        },
        messages: [{ role: "user", content: "x" }],
        tools: [adminOnly],
        ctx: { role: ROLES.admin },
        guard: loopGuard(),
    });
    assert.ok(seen.some((s) => /grep called 3 times in a row/.test(s)));
    assert.ok(
        seen.some(
            (s) =>
                s.startsWith("[mcp__github__get_issue]") &&
                s.includes(BLOCKED_REPEAT_ERROR),
        ),
    );
});

test("bot-side calls in one round run in parallel", async () => {
    let inFlight = 0;
    let most = 0;
    const slow = {
        name: "slow",
        description: "",
        parameters: { type: "object", properties: {} },
        run: async () => {
            most = Math.max(most, ++inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight--;
            return "ok";
        },
    };
    let round = 0;
    await converse({
        ask: async () =>
            round++
                ? say("done")
                : [
                      call("slow", {}, "s1"),
                      call("slow", {}, "s2"),
                      call("slow", {}, "s3"),
                  ],
        messages: [{ role: "user", content: "x" }],
        tools: [slow],
        ctx: { role: ROLES.member },
    });
    assert.equal(most, 3);
});

test("only the old Polli's lookup actions are cached; live state is always fetched", async () => {
    const cache = readCache(60_000, () => 0);
    let runs = 0;
    const pr = {
        name: "github_pr",
        description: "",
        parameters: {
            type: "object",
            properties: { action: { type: "string" } },
        },
        actions: { get: ROLES.member, get_checks: ROLES.member },
        run: async () => ({ n: ++runs }),
    };
    const ctx = { role: ROLES.member, userId: "1", channelId: "c" };
    const checks = { name: "github_pr", arguments: '{"action":"get_checks"}' };
    await execute([pr], checks, ctx, cache);
    await execute([pr], checks, ctx, cache);
    assert.equal(runs, 2);
    const get = { name: "github_pr", arguments: '{"action":"get"}' };
    await execute([pr], get, ctx, cache);
    await execute([pr], get, ctx, cache);
    assert.equal(runs, 3);
});
