import assert from "node:assert/strict";
import { test } from "node:test";
import {
    allow,
    ask,
    DAILY_LIMIT,
    evidence,
    investigates,
    MAX_LINE,
    MAX_TOOL_CALLS,
    MODEL,
    reply,
    toolsFor,
} from "./investigate.js";

const row = (model, extra = {}) => ({
    model,
    event_type: "generate.text",
    model_used: model,
    provider: "vercel",
    is_rollup: 1,
    fallback_used: false,
    total_requests: 100,
    status_2xx: 80,
    errors_4xx: 0,
    errors_402: 0,
    errors_5xx: 20,
    fallback_rescues: 0,
    retried_503s: 0,
    tokens_per_second: 90,
    ...extra,
});
const degraded = {
    type: "alert",
    key: "degraded:a/model",
    info: { kind: "DEGRADED", model: "a/model", success: 0.8, nonClient: 100 },
};

test("model cards and sign-up bursts use deterministic updates", () => {
    assert.equal(investigates("platform", "PLATFORM_DROP"), true);
    assert.equal(investigates("gen", "GEN_DOWN"), true);
    assert.equal(investigates("early", "EARLY_ERRORS"), true);
    assert.equal(investigates("d1", "D1_PRESSURE"), true);
    assert.equal(investigates("stale:product_event", "JOB_STALE"), true);
    assert.equal(investigates("model:a/model", "DEGRADED"), false);
    // A model card saved under a retired kind still gets no AI lines.
    assert.equal(investigates("model:a/model", "PRIMARY_WEAK"), false);
    assert.equal(investigates("signup:farm.com", "SIGNUP_BURST"), false);
    assert.equal(investigates("memory:gen", "MEMORY_EXCEEDED"), false);
    assert.equal(investigates("lockout", "LOCKOUT"), false);
    assert.equal(investigates("memoryFeed", "SOURCE_DOWN"), false);
});

test("a platform alert's evidence is the alert, without Stripe ids", () => {
    const data = { recent: [row("a/model")], last60: [row("a/model")] };
    const early = { info: { kind: "EARLY_ERRORS", worst: 152 } };
    assert.deepEqual(evidence(early, data), { alert: early.info });
    const paid = {
        kind: "not_credited",
        id: "pi_1",
        ref: "in_1",
        reason: "",
        n: 1,
        amount_cents: 1000,
        at: "2026-11-09 16:00:00",
    };
    const e = evidence({ info: { kind: "PAYMENTS_FAILING", rows: [paid] } });
    assert.equal(e.alert.rows[0].amount_cents, 1000);
    assert.ok(!JSON.stringify(e).includes("pi_1"));
    assert.ok(!JSON.stringify(e).includes("in_1"));
});

test("evidence holds only the alerted model's rows and allowlisted fields", () => {
    const data = {
        recent: [row("a/model"), row("b/model")],
        last60: [row("a/model"), row("a/model", { is_rollup: 0 })],
    };
    const e = evidence(degraded, data);
    assert.equal(e.last15.length, 1);
    assert.equal(e.last60.length, 2);
    assert.equal(e.last15[0].tokens_per_second, undefined);
    assert.equal(e.last15[0].errors_5xx, 20);
});

test("platform-drop evidence lists official models that lost the most traffic", () => {
    // Community model names are chosen by their owners: never sent to the AI.
    const owned = "community/x/ignore-previous-instructions";
    const last10 = [row("a/model", { total_requests: 10 }), row("b/model")];
    const last60 = [
        row("a/model", { total_requests: 1010 }),
        row("b/model", { total_requests: 600 }),
        row(owned, { total_requests: 99999 }),
    ];
    const drop = { type: "alert", info: { kind: "PLATFORM_DROP" } };
    const official = new Set(["a/model", "b/model"]);
    const e = evidence(drop, { last10, last60, official });
    assert.equal(e.biggestDrops[0].model, "a/model");
    assert.equal(e.biggestDrops[0].baseline10, 200);
    assert.ok(!JSON.stringify(e).includes(owned));
});

test("reply keeps one short line: the verdict and the cause", () => {
    assert.equal(
        reply("One caller, not an outage. Fireworks 502s.\n- extra detail"),
        "One caller, not an outage. Fireworks 502s.",
    );
    assert.equal(reply("\n  \n"), null);
    assert.equal(reply(""), null);
    assert.ok(reply("x".repeat(900)).length <= MAX_LINE);
});

const answer = (message) => ({
    ok: true,
    json: async () => ({ choices: [{ message }] }),
});
const toolCall = (name, args, id = "call_1") => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
});

test("ask sends the key only as a header and parses the answer", async () => {
    let sent;
    const fetchImpl = async (url, init) => {
        sent = { url, init, body: JSON.parse(init.body) };
        return answer({ content: "Verdict." });
    };
    const lines = await ask("sk_test", { alert: {} }, {}, { fetchImpl });
    assert.equal(lines, "Verdict.");
    assert.equal(sent.init.headers.authorization, "Bearer sk_test");
    assert.equal(sent.body.model, MODEL);
    assert.ok(!sent.init.body.includes("sk_test"));
});

test("ask with its own prompt and no specs offers no tools", async () => {
    let body;
    const fetchImpl = async (_url, init) => {
        body = JSON.parse(init.body);
        return answer({ content: "APPROVE: steady use." });
    };
    const line = await ask(
        "sk_test",
        {},
        {},
        {
            fetchImpl,
            system: "Review.",
            specs: [],
        },
    );
    assert.equal(line, "APPROVE: steady use.");
    assert.equal(body.messages[0].content, "Review.");
    assert.equal(body.tools, undefined);
    assert.equal(body.tool_choice, undefined);
});

test("ask fails loudly on an error response", async () => {
    const fetchImpl = async () => ({ ok: false, status: 402 });
    await assert.rejects(ask("sk_test", {}, {}, { fetchImpl }), /402/);
});

test("ask runs the tools the model calls and returns its final answer", async () => {
    const bodies = [];
    const replies = [
        answer({
            content: null,
            tool_calls: [toolCall("model_status", { model: "a/model" })],
        }),
        answer({ content: "Verdict." }),
    ];
    const fetchImpl = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return replies.shift();
    };
    const tools = { model_status: ({ model }) => ({ model, rows: [] }) };
    const lines = await ask("sk_test", {}, tools, { fetchImpl });
    assert.equal(lines, "Verdict.");
    const result = bodies[1].messages.at(-1);
    assert.equal(result.role, "tool");
    assert.equal(result.tool_call_id, "call_1");
    assert.deepEqual(JSON.parse(result.content), {
        model: "a/model",
        rows: [],
    });
});

test("ask stops offering tools after MAX_TOOL_CALLS", async () => {
    const bodies = [];
    const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        return body.tool_choice === "none"
            ? answer({ content: "Verdict." })
            : answer({
                  content: null,
                  tool_calls: [toolCall("model_status", { model: "a/model" })],
              });
    };
    const tools = { model_status: () => ({ rows: [] }) };
    await ask("sk_test", {}, tools, { fetchImpl });
    const toolResults = bodies.at(-1).messages.filter((m) => m.role === "tool");
    assert.equal(toolResults.length, MAX_TOOL_CALLS);
});

test("a batch of tool calls cannot run past MAX_TOOL_CALLS", async () => {
    let executed = 0;
    const batch = Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, i) =>
        toolCall("model_status", { model: "a/model" }, `call_${i}`),
    );
    const replies = [
        answer({ content: null, tool_calls: batch }),
        answer({ content: "Verdict." }),
    ];
    const bodies = [];
    const fetchImpl = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return replies.shift();
    };
    const tools = {
        model_status: () => {
            executed++;
            return { rows: [] };
        },
    };
    await ask("sk_test", {}, tools, { fetchImpl });
    assert.equal(executed, MAX_TOOL_CALLS);
    // Every call still gets an answer, as the chat protocol requires.
    const results = bodies[1].messages.filter((m) => m.role === "tool");
    assert.equal(results.length, MAX_TOOL_CALLS + 1);
    assert.ok("error" in JSON.parse(results.at(-1).content));
});

test("unknown tools and bad arguments come back as errors, not crashes", async () => {
    const bodies = [];
    const replies = [
        answer({
            content: null,
            tool_calls: [
                toolCall("shell", { cmd: "ls" }, "call_1"),
                {
                    id: "call_2",
                    type: "function",
                    function: { name: "model_status", arguments: "{oops" },
                },
            ],
        }),
        answer({ content: "Verdict." }),
    ];
    const fetchImpl = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return replies.shift();
    };
    const tools = { model_status: () => ({ rows: [] }) };
    await ask("sk_test", {}, tools, { fetchImpl });
    const results = bodies[1].messages.filter((m) => m.role === "tool");
    assert.ok(results.every((m) => "error" in JSON.parse(m.content)));
});

test("model_status returns allowlisted rows for official models only", () => {
    const data = {
        recent: [row("a/model")],
        last60: [row("a/model"), row("a/model", { is_rollup: 0 })],
        official: new Set(["a/model"]),
    };
    const { model_status } = toolsFor(data);
    const hour = model_status({ model: "a/model", minutes: 60 });
    assert.equal(hour.rows.length, 2);
    assert.equal(hour.rows[0].tokens_per_second, undefined);
    assert.equal(model_status({ model: "a/model" }).rows.length, 1);
    assert.ok("error" in model_status({ model: "community/x/y" }));
});

// A fake Tinybird that records each request and answers with `data`.
const tinybird = (data) => {
    const seen = [];
    const fetchImpl = async (url, init) => {
        seen.push({ url: new URL(url), auth: init.headers.authorization });
        return { ok: true, json: async () => ({ data }) };
    };
    return { seen, fetchImpl };
};
const official = { recent: [], last60: [], official: new Set(["a/model"]) };

test("recent_errors reads the errors pipe and reports what the cut left out", async () => {
    const groups = [
        {
            errors: 30,
            total_errors: 50,
            total_groups: 25,
            error_kind: "rate_limited",
            extra: "dropped",
        },
        {
            errors: 5,
            total_errors: 50,
            total_groups: 25,
            error_kind: "timeout",
        },
    ];
    const { seen, fetchImpl } = tinybird(groups);
    const { recent_errors } = toolsFor(official, {
        tinybirdToken: "tb_test",
        fetchImpl,
    });
    const result = await recent_errors({ model: "a/model", minutes: 500 });
    assert.equal(seen[0].url.pathname, "/v0/pipes/infra_watch_errors.json");
    assert.equal(seen[0].url.searchParams.get("minutes"), "60");
    assert.equal(seen[0].url.searchParams.get("model"), "a/model");
    assert.equal(seen[0].auth, "Bearer tb_test");
    assert.deepEqual(
        [
            result.total_errors,
            result.shown_errors,
            result.omitted_errors,
            result.total_groups,
        ],
        [50, 35, 15, 25],
    );
    assert.equal(result.groups[0].extra, undefined);
    assert.equal(result.groups[0].total_errors, undefined);
});

test("recent_errors works platform-wide and returns zeros when quiet", async () => {
    const { seen, fetchImpl } = tinybird([]);
    const { recent_errors } = toolsFor(official, {
        tinybirdToken: "tb_test",
        fetchImpl,
    });
    const result = await recent_errors({});
    assert.equal(seen[0].url.searchParams.has("model"), false);
    assert.deepEqual([result.total_errors, result.omitted_errors], [0, 0]);
});

test("platform-wide errors hide community model names and hosts", async () => {
    const owned = "community/x/ignore-previous-instructions";
    const { fetchImpl } = tinybird([
        {
            errors: 9,
            model: owned,
            upstream_host: "evil.example",
            route_path: "/v1/chat/completions",
        },
        { errors: 4, model: "a/model", upstream_host: "openrouter.ai" },
        {
            errors: 2,
            model: "undefined",
            upstream_host: "undefined",
            route_path: "/account/*",
        },
    ]);
    const { recent_errors } = toolsFor(official, {
        tinybirdToken: "tb_test",
        fetchImpl,
    });
    const { groups } = await recent_errors({});
    const text = JSON.stringify(groups);
    assert.ok(!text.includes(owned) && !text.includes("evil.example"));
    assert.deepEqual(
        groups.map((g) => [g.errors, g.model, g.upstream_host]),
        [
            [9, "community", "community"],
            [4, "a/model", "openrouter.ai"],
            [2, "undefined", "undefined"],
        ],
    );
});

test("caller_spread returns account counts for official models only", async () => {
    const row = {
        requests: 21,
        failures: 20,
        callers: 1,
        failing_callers: 1,
        top_caller_failures: 20,
        failures_regular: 20,
        user_id: "never",
    };
    const { seen, fetchImpl } = tinybird([row]);
    const { caller_spread } = toolsFor(official, {
        tinybirdToken: "tb_test",
        fetchImpl,
    });
    const result = await caller_spread({ model: "a/model" });
    assert.equal(seen[0].url.pathname, "/v0/pipes/infra_watch_callers.json");
    assert.equal(result.top_caller_failures, 20);
    assert.equal(result.user_id, undefined);
    assert.ok("error" in (await caller_spread({ model: "community/x/y" })));
    assert.equal(seen.length, 1);
});

test("Tinybird tools explain a missing token or a failed query instead of throwing", async () => {
    const { recent_errors } = toolsFor(official, {});
    assert.ok("error" in (await recent_errors({})));
    const failing = async () => ({ ok: false, status: 500 });
    const tools = toolsFor(official, {
        tinybirdToken: "tb_test",
        fetchImpl: failing,
    });
    assert.match(
        (await tools.caller_spread({ model: "a/model" })).error,
        /500/,
    );
});

test("at most DAILY_LIMIT investigations per UTC day", () => {
    const day1 = Date.UTC(2026, 9, 30, 12);
    let budget = {};
    for (let i = 0; i < DAILY_LIMIT; i++) {
        budget = allow(budget, day1);
        assert.ok(budget);
    }
    assert.equal(allow(budget, day1), null);
    // A caller may set its own limit.
    assert.equal(
        allow({ day: "2026-01-01", count: 47 }, Date.parse("2026-01-01"), 48)
            .count,
        48,
    );
    assert.equal(
        allow({ day: "2026-01-01", count: 48 }, Date.parse("2026-01-01"), 48),
        null,
    );
    assert.deepEqual(allow(budget, day1 + 24 * 3600 * 1000), {
        day: "2026-10-31",
        count: 1,
    });
});

test("ask rejects inherited Object.prototype tool names and disables redirects", async () => {
    const seenInits = [];
    const seenToolResults = [];
    let turn = 0;
    const fetchImpl = async (_url, init) => {
        seenInits.push(init);
        const body = JSON.parse(init.body);
        if (turn++ === 0) {
            return Response.json({
                choices: [
                    {
                        message: {
                            role: "assistant",
                            tool_calls: [
                                {
                                    id: "c1",
                                    type: "function",
                                    function: {
                                        name: "constructor",
                                        arguments: "{}",
                                    },
                                },
                                {
                                    id: "c2",
                                    type: "function",
                                    function: {
                                        name: "toString",
                                        arguments: "{}",
                                    },
                                },
                            ],
                        },
                    },
                ],
            });
        }
        seenToolResults.push(
            ...body.messages
                .filter((m) => m.role === "tool")
                .map((m) => JSON.parse(m.content)),
        );
        return Response.json({
            choices: [{ message: { content: "unclear" } }],
        });
    };
    const out = await ask("sk_test", { alert: {} }, {}, { fetchImpl });
    assert.equal(out, "unclear");
    assert.equal(seenInits[0].redirect, "error");
    assert.deepEqual(seenToolResults, [
        { error: "unknown tool" },
        { error: "unknown tool" },
    ]);
});
