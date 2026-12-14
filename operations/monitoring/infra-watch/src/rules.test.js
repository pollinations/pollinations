import assert from "node:assert/strict";
import { test } from "node:test";
import { compactCard } from "./compact.js";
import {
    COMMUNITY_FAILURES,
    COMMUNITY_STUCK_MS,
    CONFIRM_CHECKS,
    communityDown,
    conditions,
    dailyDigest,
    duration,
    earlyErrors,
    gpuPoolsMissing,
    heartbeat,
    jobsStale,
    legacyDown,
    lockedOut,
    memoryKills,
    noteworthy,
    paymentsFailing,
    pings,
    releaseCommands,
    renderCard,
    STALE_MS,
    signInFailing,
    snapshot,
    step,
    waiting,
} from "./rules.js";

const row = (model, ok, total, extra = {}) => ({
    model,
    is_rollup: 1,
    total_requests: total,
    status_2xx: ok,
    errors_4xx: 0,
    retried_503s: 0,
    fallback_rescues: 0,
    ...extra,
});
const official = new Set(["a/model", "b/model"]);
const busy = [row("a/model", 6000, 6000)];
const quiet = (rows) => ({
    recent: rows,
    last10: busy,
    last60: [row("a/model", 36000, 36000)],
    official,
});
// One backend route of a model: a provider's attempts, primary by default.
const route = (model, provider, ok, total, extra = {}) =>
    row(model, ok, total, {
        is_rollup: 0,
        provider,
        fallback_used: false,
        ...extra,
    });
const MIN = 60 * 1000;
// A card's text as the phone shows it: without the title's colour codes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI codes start with ESC
const plain = (text) => text.replace(/\u001b\[[\d;]*m/g, "");

// --- detection -------------------------------------------------------------

test("healthy traffic raises nothing", () => {
    assert.deepEqual(conditions(quiet([row("a/model", 99, 100)])), {});
});

test("degraded official model, ignoring 4xx and thin samples", () => {
    const found = conditions(
        quiet([
            row("a/model", 80, 120, { errors_4xx: 20 }),
            row("b/model", 0, 9),
            row("community/x/y", 0, 500),
        ]),
    );
    assert.deepEqual(Object.keys(found), ["model:a/model"]);
    assert.equal(found["model:a/model"].kind, "DEGRADED");
    assert.equal(found["model:a/model"].success, 0.8);
});

test("degraded needs at least 5 failed requests", () => {
    // Live case: deepseek 11/13 is 84.6%, but only 2 requests failed.
    assert.deepEqual(conditions(quiet([row("a/model", 11, 13)])), {});
    assert.equal(
        conditions(quiet([row("a/model", 25, 30)]))["model:a/model"].kind,
        "DEGRADED",
    );
});

test("primary weak: the primary route fails but callers are fine", () => {
    // Live case: gemma-4-26b's primary fails 3 in 4, its fallback saves all.
    const found = conditions(
        quiet([
            row("a/model", 64, 64),
            route("a/model", "openrouter", 26, 102),
            route("a/model", "deepinfra", 38, 38, { fallback_used: true }),
        ]),
    );
    assert.equal(found["model:a/model"].kind, "PRIMARY_WEAK");
});

test("a full GPU queue spilling 503s to the fallback is no weak primary", () => {
    // Live case, 11 Dec 09:51: flux's Vast workers answered 26 of 85
    // requests with queue-full 503s, and DeepInfra served them.
    const flux = (retried) =>
        conditions(
            quiet([
                row("a/model", 85, 85),
                route("a/model", "vast", 59, 85, { retried_503s: retried }),
                route("a/model", "deepinfra", 26, 26, { fallback_used: true }),
            ]),
        );
    assert.deepEqual(flux(26), {});
    // Other primary failures still count.
    assert.equal(flux(0)["model:a/model"].kind, "PRIMARY_WEAK");
});

test("our own failures before any provider call do not weaken the primary", () => {
    const found = conditions(
        quiet([
            row("a/model", 92, 100),
            route("a/model", "deepinfra", 20, 20),
            route("a/model", "pollinations", 0, 8),
            route("a/model", "aws", 72, 72, { fallback_used: true }),
        ]),
    );
    assert.deepEqual(found, {});
});

test("the daily lists models whose callers got errors, a failed fallback included, then real fallback rescues", () => {
    const fallback = { fallback_used: true };
    const rows = [
        // 12% of callers failed: no fallback.
        row("a/model", 880, 1000),
        route("a/model", "bfl", 880, 1000),
        // Primary failed 300 of 1000; the fallback answered 300.
        row("b/model", 1000, 1000, { fallback_rescues: 300 }),
        route("b/model", "deepinfra", 700, 1000),
        route("b/model", "groq", 300, 300, fallback),
        // Primary failed every request and the fallback answered with 4xx:
        // callers got errors, and nothing was saved.
        row("c/model", 0, 500, { errors_4xx: 500 }),
        route("c/model", "openrouter", 0, 500),
        route("c/model", "deepinfra", 0, 500, { ...fallback, errors_4xx: 500 }),
        // 200 rescues, all of them 503 spills off a full primary queue.
        row("d/model", 1000, 1000, { fallback_rescues: 200 }),
        route("d/model", "gpu", 800, 1000, { retried_503s: 200 }),
        route("d/model", "fal", 200, 200, fallback),
        // A long name loses its provider first.
        row("black-forest-labs/flux.1.1-pro", 900, 1000),
        // A community model is never listed.
        row("x/model", 0, 1000),
    ];
    const official = new Set([
        "a/model",
        "b/model",
        "c/model",
        "d/model",
        "black-forest-labs/flux.1.1-pro",
    ]);
    const card = dailyDigest(rows, official, "2026-12-13");
    assert.deepEqual(
        plain(card.text)
            .split("\n")
            .slice(2, -2)
            .map((line) => line.slice(2, -2).trimEnd()),
        [
            "USERS GOT ERRORS          failed",
            "c/model                      500 100%",
            "a/model                      120  12%",
            "flux.1.1-pro                 100  10%",
            "",
            "FALLBACK SAVED IT          saved",
            "b/model                      300  30%",
        ],
    );
    assert.match(plain(card.text), /DAILY · 13 Dec/);
    // A day without either posts nothing.
    assert.equal(dailyDigest(rows.slice(8, 11), official, "2026-12-13"), null);
});

test("platform drop against the previous 50 minutes", () => {
    const found = conditions({
        recent: [],
        last10: [row("a/model", 1000, 1000)],
        last60: [row("a/model", 31000, 31000)],
        official,
    });
    assert.equal(found.platform.kind, "PLATFORM_DROP");
});

test("hostname split tells Worker down from domain down", () => {
    const none = { public: false, upstream: false };
    assert.deepEqual(Object.keys(conditions({ hosts: none })), ["gen"]);
    const pubDown = conditions({
        ...quiet([]),
        hosts: { public: false, upstream: true },
    });
    assert.equal(pubDown.public.kind, "PUBLIC_DOWN");
});

// --- incidents -------------------------------------------------------------

const degraded = (success = 0.5, extra = {}) => ({
    "model:a/model": {
        kind: "DEGRADED",
        model: "a/model",
        success,
        nonClient: 20,
        routes: [],
        ...extra,
    },
});

test("an incident opens once, then only updates while the problem lasts", () => {
    let r = step({}, degraded(), 0);
    assert.deepEqual(r.actions, [{ type: "open", key: "model:a/model" }]);
    assert.equal(r.state.open["model:a/model"].openedAt, 0);
    // Hours later, still the same card: no reposts, no reminders.
    for (const t of [1, 60, 180, 400]) {
        r = step(r.state, degraded(), t * MIN);
        assert.deepEqual(r.actions, [{ type: "update", key: "model:a/model" }]);
    }
    assert.equal(r.state.open["model:a/model"].openedAt, 0);
});

// Enter's card moves between throttled and down.
const throttled = { enter: { kind: "ENTER_THROTTLED", error: "HTTP 429" } };
const enterDown = { enter: { kind: "ENTER_DOWN", error: "HTTP 500" } };
// Enter's card opens once confirmed, here at minute 0.
const openThrottled = () => {
    let r = {};
    for (let t = 1 - CONFIRM_CHECKS; t <= 0; t++)
        r = step(r.state ?? {}, throttled, t * MIN);
    return r;
};

test("a status change counts only after it held for 3 checks", () => {
    let r = openThrottled();
    for (let t = 1; t < CONFIRM_CHECKS; t++) {
        r = step(r.state, enterDown, t * MIN);
        assert.equal(r.state.open.enter.kind, "ENTER_THROTTLED");
    }
    r = step(r.state, enterDown, CONFIRM_CHECKS * MIN);
    assert.equal(r.state.open.enter.kind, "ENTER_DOWN");
    // The newest numbers are always kept, even before a change counts.
    assert.equal(r.state.open.enter.info.kind, "ENTER_DOWN");
});

test("an open model keeps sampling when its 15-minute opening condition clears", () => {
    let r = step({}, degraded(), 0);
    for (let t = 1; t < 20; t++) {
        r = step(r.state, {}, t * MIN);
        assert.deepEqual(r.actions, [{ type: "update", key: "model:a/model" }]);
    }
});

test("gen down needs 3 checks in a row, then closes as soon as gen is back", () => {
    const found = { gen: { kind: "GEN_DOWN" } };
    let r = step({}, found, 0);
    r = step(r.state, found, 1);
    assert.equal(r.actions.length, 0);
    r = step(r.state, found, 2);
    assert.equal(r.actions[0].type, "open");
    r = step(r.state, {}, 3);
    assert.equal(r.actions[0].type, "close");
});

test("Enter down opens after 3 checks and closes on its own check, whatever gen does", () => {
    const enter = { kind: "ENTER_DOWN", error: "HTTP 500" };
    const gen = { kind: "GEN_DOWN" };
    let r = { state: {} };
    for (const t of [1, 2, 3]) r = step(r.state, { gen, enter }, t);
    assert.deepEqual(
        r.actions.map((a) => `${a.type} ${a.key}`),
        ["open gen", "open enter"],
    );
    // Enter answers again while gen is still down: only Enter closes.
    r = step(r.state, { gen }, 4);
    assert.deepEqual(
        r.actions.map((a) => `${a.type} ${a.key}`),
        ["update gen", "close enter"],
    );
    // And while the status data is down.
    const analytics = { kind: "ANALYTICS_DOWN" };
    for (const t of [5, 6, 7]) r = step(r.state, { analytics, enter }, t);
    r = step(r.state, { analytics }, 8);
    assert.ok(r.actions.some((a) => a.type === "close" && a.key === "enter"));
});

// Rows as infra_watch_payments returns them.
const webhook5xx = {
    kind: "server_error",
    id: "/api/webhooks/stripe",
    ref: "",
    amount_cents: 0,
    reason: "500",
    n: 3,
    at: "2026-11-08 14:40:02",
};
const unpaid = (id, at, extra = {}) => ({
    kind: "not_credited",
    id,
    ref: "",
    amount_cents: 1000,
    reason: "",
    n: 1,
    at,
    ...extra,
});

test("payments fail on any row and open on the first check with a ping", () => {
    assert.deepEqual(paymentsFailing([]), {});
    const rows = [
        unpaid("pi_late", "2026-11-08 14:32:15", {
            ref: "in_late",
            amount_cents: 1065,
        }),
        unpaid("pi_pack", "2026-11-08 13:00:00"),
        webhook5xx,
    ];
    let r = step({}, paymentsFailing(rows), 1);
    assert.deepEqual(
        r.actions.map((a) => `${a.type} ${a.key}`),
        ["open payments"],
    );
    const card = renderCard("payments", r.state.open.payments, { now: 1 });
    assert.ok(card.ping);
    assert.equal(card.color, 0xe24b4a);
    const text = plain(card.text);
    assert.ok(text.includes("FAILING: payments"));
    // The server error first, then the payments oldest first, with ids.
    const order = [
        "/api/webhooks/stripe",
        "3x 500 in 15 min, last 11-08 14:40 UTC",
        "pi_pack",
        "$10.00 pack, 11-08 13:00 UTC",
        "no credit recorded",
        "pi_late",
        "in_late",
        "$10.65 auto top-up, 11-08 14:32 UTC",
    ].map((part) => text.indexOf(part));
    assert.ok(
        order.every((at, i) => at > (order[i - 1] ?? -1)),
        order,
    );
    r = step(r.state, {}, 2);
    assert.equal(r.actions[0].type, "close");
});

// 8 Nov 2026: D1 stalls of a few seconds, minutes apart.
const minute = (time, failures, d1_failures = failures, top_route = "/*") => ({
    minute: `2026-11-08 ${time}:00`,
    failures,
    d1_failures,
    top_route,
});
const bursts = [
    minute("15:20", 2, 0),
    minute("15:21", 232, 230),
    minute("15:25", 2, 2, "/v1/models"),
    minute("15:32", 82, 82, "/image/:prompt"),
];

test("early errors fail on any minute of 25+ failed requests in the window", () => {
    assert.deepEqual(
        earlyErrors([minute("15:20", 24), minute("15:25", 3)]),
        {},
    );
    assert.deepEqual(earlyErrors(bursts).early, {
        kind: "EARLY_ERRORS",
        severe: true,
        worst: 232,
        worstOk: null,
        worstSeconds: null,
        route: "/*",
        bursts: 2,
        minutes: [":21", ":32"],
        failures: 318,
        ok: 0,
        d1: 314,
        r2: 0,
        firstAt: Date.UTC(2026, 10, 8, 15, 21),
        lastAt: Date.UTC(2026, 10, 8, 15, 32),
    });
});

test("early errors open on their first check, ping, and close once clean", () => {
    let r = step({}, earlyErrors(bursts), 1);
    assert.deepEqual(
        r.actions.map((a) => `${a.type} ${a.key}`),
        ["open early"],
    );
    const card = renderCard("early", r.state.open.early, { now: 1 });
    assert.ok(card.ping);
    assert.equal(card.color, 0xe24b4a);
    const text = plain(card.text);
    assert.ok(text.includes("ERROR BURST: Enter database (D1)"));
    assert.ok(text.includes("232 reqs failed in 1 min"));
    assert.ok(text.includes("314 database, 4 other"));
    assert.ok(text.includes("318 requests in 30 min"));
    assert.ok(text.includes("2026-11-08 15:32 UTC"));
    r = step(r.state, {}, 40 * 60_000);
    assert.equal(r.actions[0].type, "close");
    // Closed, it keeps its box and says how long requests failed (15:21 to
    // the end of 15:32), not how long the card stayed open.
    const closed = renderCard("early", r.actions[0].incident);
    assert.ok(plain(closed.text).includes("232 reqs failed in 1 min"));
    assert.equal(closed.text.split("\n").at(-1), "### ⏱️ Burst lasted 12 min");
});

// 23 Nov 2026: a 6-second blip at 00:48, then at 13:02 the first of nine bad
// minutes, each with the requests served in it.
const sized = (time, failures, ok, error_seconds) => ({
    ...minute(time, failures),
    ok,
    error_seconds,
    window_ok: 18_000,
});
test("a lone small burst is orange and pings nobody; a large or sustained one is red and pings", () => {
    const blip = step({}, earlyErrors([sized("00:48", 29, 592, 6)]), 1);
    const card = renderCard("early", blip.state.open.early, { now: 1 });
    assert.equal(card.ping, false);
    assert.equal(card.color, 0xd85a30);
    const text = plain(card.text);
    assert.ok(text.includes("29 reqs failed in 1 min"));
    assert.ok(text.includes("621 requests in that minute"));
    assert.ok(text.includes("29 requests in 30 min"));
    assert.doesNotMatch(text, /AT /);

    // One minute losing a fifth of its requests is severe at once.
    const large = earlyErrors([sized("13:02", 145, 600, 9)]).early;
    assert.equal(large.severe, true);
    // So are three small ones in the window, shown with their rhythm.
    const sustained = earlyErrors([
        sized("13:02", 30, 600, 5),
        sized("13:04", 30, 600, 5),
        sized("13:06", 30, 600, 5),
    ]).early;
    assert.equal(sustained.severe, true);
    const r = step({}, { early: sustained }, 1);
    const red = renderCard("early", r.state.open.early, { now: 1 });
    assert.ok(red.ping);
    assert.equal(red.color, 0xe24b4a);
    assert.ok(plain(red.text).includes(":02 :04 :06"));
});

test("a small burst that turns severe pings, and one that only doubles while small does not", () => {
    const at = (worst, severe) =>
        snapshot({ kind: "EARLY_ERRORS", info: { worst, severe } });
    assert.match(noteworthy(at(29, false), at(40, true)), /sustained/);
});

test("a payments card lists at most three payments", () => {
    const rows = ["01", "02", "03", "04", "05"].map((m) =>
        unpaid(`pi_${m}`, `2026-11-08 10:${m}:00`),
    );
    const r = step({}, paymentsFailing(rows), 1);
    const text = plain(
        renderCard("payments", r.state.open.payments, { now: 1 }).text,
    );
    assert.ok(text.includes("pi_03"));
    assert.ok(!text.includes("pi_04"));
    assert.ok(text.includes("+2 more payments"));
});

test("the generation route alone does not establish why a request failed", () => {
    const r = step(
        {},
        earlyErrors([minute("15:21", 40, 10, "/internal/generation/:id")]),
        1,
    );
    const text = plain(
        renderCard("early", r.state.open.early, { now: 1 }).text,
    );
    assert.ok(text.includes("ERROR BURST: requests without a model label"));
    assert.ok(text.includes("10 database, 30 other"));
    assert.doesNotMatch(text, /R2|sign-in|billing/);
});

test("confirmed R2 writes name the generation result failure and preserve mixed counts", () => {
    const rows = [
        { ...minute("11:26", 66, 3), r2_failures: 60 },
        {
            ...minute("11:27", 147, 0, "/internal/generation/:id"),
            r2_failures: 147,
        },
    ];
    const r = step({}, earlyErrors(rows), 1);
    const text = plain(
        renderCard("early", r.state.open.early, { now: 1 }).text,
    );
    assert.ok(
        text.includes("ERROR BURST: R2 failed to save generation results"),
    );
    assert.ok(text.includes("207 R2, 3 database, 3 other"));
    assert.doesNotMatch(text, /API keys|sign-in|billing/);
});

test("an early-errors burst pings again only once it doubles the worst one pinged", () => {
    const at = (worst) => snapshot({ kind: "EARLY_ERRORS", info: { worst } });
    // A doubled burst also earns the card an AI line.
    assert.equal(noteworthy(at(232), at(400)), null);
    assert.match(noteworthy(at(232), at(464)), /232 to 464/);
});

test("sign-in fails under 60% sessions with 10+ returns, never at a week's worst", () => {
    assert.deepEqual(signInFailing([]), {});
    assert.deepEqual(signInFailing([{ returned: 9, completed: 0 }]), {});
    // 80%, the worst half hour of 1-7 Nov 2026.
    assert.deepEqual(signInFailing([{ returned: 100, completed: 80 }]), {});
    assert.deepEqual(signInFailing([{ returned: 10, completed: 6 }]), {});
    assert.deepEqual(signInFailing([{ returned: 10, completed: 5 }]).signin, {
        kind: "SIGN_IN_FAILING",
        returned: 10,
        completed: 5,
    });
});

test("sign-in opens after 3 failing checks, pings, and closes on a good one", () => {
    const failing = signInFailing([{ returned: 40, completed: 12 }]);
    let r = step({}, failing, 1);
    r = step(r.state, failing, 2);
    assert.deepEqual(r.actions, []);
    r = step(r.state, failing, 3);
    assert.deepEqual(
        r.actions.map((a) => `${a.type} ${a.key}`),
        ["open signin"],
    );
    const card = renderCard("signin", r.state.open.signin, { now: 3 });
    assert.ok(card.ping);
    assert.equal(card.color, 0xe24b4a);
    const text = plain(card.text);
    assert.ok(text.includes("FAILING: sign-in (GitHub, Google)"));
    assert.ok(text.includes("12 of 40 returns 30m (30%)"));
    r = step(r.state, {}, 4);
    assert.equal(r.actions[0].type, "close");
});

test("analytics outage pauses model incidents but is not gen down", () => {
    let r = step({}, degraded(), 0);
    const blind = conditions({ analyticsDown: true });
    for (const t of [1, 2, 3]) r = step(r.state, blind, t);
    assert.deepEqual(
        r.actions.map((a) => a.key),
        ["analytics"],
    );
    assert.ok(r.state.open["model:a/model"]);
});

test("one hostname down, then both down: no false close", () => {
    let r = { state: {} };
    const pubDown = conditions({
        ...quiet([]),
        hosts: { public: false, upstream: true },
    });
    for (const t of [1, 2, 3]) r = step(r.state, pubDown, t);
    const bothDown = conditions({ hosts: { public: false, upstream: false } });
    for (const t of [4, 5, 6]) {
        r = step(r.state, bothDown, t);
        assert.ok(!r.actions.some((a) => a.type === "close"));
    }
    assert.ok(r.state.open.public);
    assert.ok(r.state.open.gen);
});

// --- the card --------------------------------------------------------------

const opened = (extra = {}) => {
    const info = {
        kind: "DEGRADED",
        model: "a/model",
        success: 0.62,
        nonClient: 40,
        callers: { callers: 9, failing_callers: 7 },
        routes: [
            { provider: "fireworks", fallback: false, ok: 25, attempts: 40 },
            { provider: "deepinfra", fallback: true, ok: 0, attempts: 15 },
        ],
    };
    return {
        kind: "DEGRADED",
        openedAt: 60 * MIN,
        start: info,
        info,
        ...extra,
    };
};

const sample = {
    from: 55 * MIN,
    at: 60 * MIN,
    state: "Detected",
    requests: 40,
    failures: 5,
    callers: 9,
    failing_callers: 2,
    routes: [
        {
            provider: "azure",
            fallback: false,
            attempts: 40,
            failures: 15,
        },
        {
            provider: "aws",
            fallback: true,
            attempts: 15,
            failures: 5,
        },
        { provider: "openai", fallback: true, attempts: 0, failures: 0 },
    ],
};

test("model cards show one short line per measure and every configured route", () => {
    const incident = opened({ timeline: [sample], affectedAccounts: 2 });
    const card = renderCard("model:a/model", incident, { now: 63 * MIN });
    assert.equal(card.color, 0xe24b4a);
    assert.equal(card.ping, true);
    assert.match(plain(card.text), /┌─ OPEN · a\/model/);
    assert.match(card.text, /2 unique accounts hit overall/);
    const timeline = card.text.split("**5-minute updates**")[1];
    assert.deepEqual(timeline.split("\n\n")[1].split("\n"), [
        "**🔴 <t:3600:t> · Detected**",
        "5 out of 40 requests failed",
        "2 out of 9 accounts hit",
        "• Primary · azure · 15 out of 40 failed",
        "• Fallback 1 · aws · 5 out of 15 failed",
        "• Fallback 2 · openai · No attempts",
    ]);
    assert.match(card.text, /⏱️ Open.*<t:3600:R>$/);
});

test("a rescued interval stays yellow while earlier customer impact keeps the card red", () => {
    const rescued = {
        ...sample,
        state: "No customers hit",
        failures: 0,
        failing_callers: 0,
        routes: [sample.routes[0], { ...sample.routes[1], failures: 0 }],
    };
    const card = (affectedAccounts) =>
        renderCard(
            "model:a/model",
            opened({
                timeline: [rescued],
                affectedAccounts,
            }),
        );
    assert.equal(card(0).color, 0xef9f27);
    assert.equal(card(2).color, 0xe24b4a);
    assert.match(card(2).text, /🟡 <t:3600:t> · No customers hit/);
    assert.doesNotMatch(card(0).text, /accounts hit|0 accounts/);
    assert.match(card(2).text, /• Fallback 1 · aws/);
});

test("model cards show our own failures apart from the primary", () => {
    const { text } = renderCard(
        "model:a/model",
        opened({
            timeline: [
                {
                    ...sample,
                    routes: [
                        sample.routes[0],
                        {
                            provider: "pollinations",
                            fallback: false,
                            attempts: 3,
                            failures: 3,
                        },
                    ],
                },
            ],
        }),
    );
    assert.match(text, /• Primary · azure · 15 out of 40 failed/);
    assert.match(
        text,
        /• Pollinations · no provider called · 3 out of 3 failed/,
    );
});

test("routes with exclusively excluded responses differ from unused routes", () => {
    const inactive = {
        provider: "openai",
        fallback: true,
        attempts: 0,
        failures: 0,
        excluded: 12,
    };
    const { text } = renderCard(
        "model:a/model",
        opened({
            timeline: [{ ...sample, routes: [inactive] }],
        }),
    );
    assert.match(text, /Fallback 1 · openai · 12 excluded \(4xx\)/);
    assert.doesNotMatch(text, /No attempts/);
});

test("recovery is green, keeps earlier impact, and ends with the elapsed duration", () => {
    const last = {
        ...sample,
        at: 65 * MIN,
        from: 60 * MIN,
        state: "Recovered",
        requests: 6,
        failures: 0,
        callers: 3,
        failing_callers: 0,
        routes: [
            { provider: "azure", fallback: false, attempts: 6, failures: 0 },
        ],
    };
    const card = renderCard(
        "model:a/model",
        opened({
            closedAt: last.at,
            timeline: [sample, last],
            affectedAccounts: 2,
            pinged: false,
        }),
    );
    assert.equal(card.color, 0x639922);
    assert.equal(card.ping, false);
    assert.match(card.text, /🔴 <t:3600:t> · Detected/);
    assert.match(plain(card.text), /┌─ RECOVERED · a\/model/);
    assert.match(card.text, /Detected <t:3600:t> · Recovered <t:3900:t>/);
    assert.match(card.text, /🟢 <t:3900:t> · Recovered/);
    assert.match(card.text, /0 out of 6 requests failed/);
    assert.doesNotMatch(card.text, /0 out of 3 accounts hit/);
    assert.match(card.text, /Lasted 5 min$/);
});

test("an idle or excluded-only window leaves the model card untouched; an unavailable measurement is explicit", () => {
    const card = (timeline) =>
        renderCard("model:a/model", opened({ timeline, affectedAccounts: 2 }))
            .text;
    const idle = {
        from: 60 * MIN,
        at: 65 * MIN,
        state: "No eligible requests",
        requests: 0,
        failures: 0,
        callers: 0,
        failing_callers: 0,
        routes: [{ provider: "azure", attempts: 0, failures: 0, excluded: 5 }],
    };
    assert.equal(card([sample, idle]), card([sample]));
    const missing = {
        from: 65 * MIN,
        at: 70 * MIN,
        state: "Data unavailable",
        requests: null,
    };
    const text = card([sample, idle, missing]);
    assert.match(text, /At least 2 unique accounts hit/);
    assert.match(text, /<t:4200:t> · Data unavailable/);
    assert.match(text, /Request and account counts unavailable/);
    assert.doesNotMatch(
        text,
        /No measurement between|No eligible requests|undefined|0 out of 0/,
    );
});

test("long incidents keep the newest complete measurements within Discord's embed limit", () => {
    const timeline = Array.from({ length: 70 }, (_, i) => ({
        ...sample,
        from: i * 5 * MIN,
        at: (i + 1) * 5 * MIN,
        state: i === 69 ? "Recovered" : "Still failing",
    }));
    const card = renderCard(
        "model:a/model",
        opened({ closedAt: timeline.at(-1).at, timeline }),
    );
    assert.ok(card.text.length <= 4096);
    assert.match(card.text, /Earlier updates omitted/);
    assert.doesNotMatch(card.text, /<t:300:t>/);
    assert.match(card.text, /<t:21000:t> · Recovered/);
    assert.match(
        card.text,
        /Fallback 2 · openai · No attempts\n\n### ⏱️ Lasted [^\n]+$/,
    );
    assert.equal(
        card.text.match(/requests failed/g).length,
        card.text.match(/Fallback 2/g).length,
    );
});

test("the community monitor is down after 3 failed cycles in a row, or one stuck for 3 hours", () => {
    const at = 1_000_000;
    const hours = (n) => at + n * 60 * 60_000;
    assert.deepEqual(communityDown(undefined, at, false), {});
    // Fewer failures, or a pause with nothing running, tell nothing.
    assert.deepEqual(
        communityDown(
            { at, failures: COMMUNITY_FAILURES - 1 },
            hours(1),
            false,
        ),
        {},
    );
    assert.deepEqual(communityDown({ at }, hours(24), false), {});
    // A slow but healthy cycle right after a pause is no failure.
    assert.deepEqual(communityDown({ at: hours(24) }, hours(24.5), true), {});
    const { community } = communityDown(
        { at, failures: COMMUNITY_FAILURES, error: "probe key refused (402)" },
        hours(1.5),
        false,
    );
    assert.equal(community.error, "probe key refused (402)");
    // Still running long after it started, even the first cycle, is stuck.
    assert.equal(
        communityDown({ at }, at + COMMUNITY_STUCK_MS, true).community.error,
        "a cycle has run for 3+ hours",
    );
    const card = renderCard(
        "community",
        { kind: "COMMUNITY_DOWN", openedAt: at, info: community },
        { now: at },
    );
    assert.match(plain(card.text), /┌─ DOWN: community monitor ─/);
    assert.match(plain(card.text), /ERROR {3}probe key refused \(402\)/);
    assert.equal(card.ping, true);
});

test("infrastructure cards turn green and show the confirmed recovery", () => {
    const gen = { kind: "GEN_DOWN", openedAt: 0, info: { kind: "GEN_DOWN" } };
    const open = renderCard("gen", gen, { now: 0 });
    assert.equal(open.color, 0xe24b4a);
    assert.match(plain(open.text), /┌─ DOWN: gen Worker ─/);
    const closed = renderCard("gen", { ...gen, closedAt: 7 * MIN });
    // No request counts: it keeps its status, and red.
    assert.match(plain(closed.text), /┌─ RECOVERED: gen Worker ─/);
    // It keeps its box as last seen.
    assert.match(plain(closed.text), /Gen responds to its health check/);
    assert.equal(closed.color, 0x639922);
    assert.equal(closed.text.split("\n").at(-1), "### ⏱️ Lasted 7 min");
});

test("who an opening card pings", () => {
    const ping = (incident) => renderCard("k", incident, { now: 0 }).ping;
    // 11 Dec 01:48: qwen3guard failed one account, outside its last 5-minute
    // sample, which counted 0 failing callers. That card pinged.
    const one = opened({
        affectedAccounts: 1,
        info: { ...opened().info, callers: { callers: 1, failing_callers: 0 } },
    });
    assert.equal(ping(one), false);
    assert.equal(ping(opened({ affectedAccounts: 2 })), true);
    const host = (kind) => ({ kind, openedAt: 0, info: { kind } });
    assert.equal(ping(host("PUBLIC_DOWN")), true);
    assert.equal(ping(host("UPSTREAM_DOWN")), false);
    // 7 Dec 07:00: one D1 stall opened a D1 card and a red burst card.
    const burst = (d1) => ({
        kind: "EARLY_ERRORS",
        info: { severe: true, failures: 111, d1 },
    });
    const d1Open = { d1: { kind: "D1_PRESSURE" } };
    assert.equal(pings(burst(109), d1Open), false);
    assert.equal(pings(burst(109), {}), true);
    assert.equal(pings(burst(10), d1Open), true);
});

test("durations read plainly", () => {
    assert.equal(duration(20 * 1000), "under 1 min");
    assert.equal(duration(47 * MIN), "47 min");
    assert.equal(duration(121 * MIN), "2 h 01 min");
});

test("an AI line pending for too long counts as abandoned", () => {
    // A restart drops the in-memory AI task, but its pending flag was saved.
    assert.equal(waiting({ pending: true, pendingAt: 0 }, 2 * MIN), true);
    assert.equal(waiting({ pending: true, pendingAt: 0 }, 11 * MIN), false);
    assert.equal(waiting({ pending: true }, 0), false);
    assert.equal(waiting({ pending: false, pendingAt: 0 }, 1), false);
});

test("a sign-up burst opens a quiet card while the domain is over the limit, and ends", () => {
    const signup = { domain: "farm.com", accounts: 31, since: 1_793_404_800 };
    const found = conditions({ ...quiet(busy), signups: [signup] });
    assert.deepEqual(found, {
        "signup:farm.com": { kind: "SIGNUP_BURST", ...signup },
    });
    let r = step({}, found, 0);
    assert.deepEqual(
        r.actions.map((a) => a.type),
        ["open"],
    );
    r = step(r.state, found, MIN);
    assert.deepEqual(
        r.actions.map((a) => a.type),
        ["update"],
    );
    r = step(r.state, {}, 2 * MIN);
    assert.deepEqual(
        r.actions.map((a) => a.type),
        ["close"],
    );

    const incident = { ...r.actions[0].incident, closedAt: undefined };
    const open = renderCard("signup:farm.com", incident, { now: 2 * MIN });
    assert.equal(open.ping, false);
    assert.equal(open.color, 0xe24b4a);
    assert.match(open.text, /QUEST SPENDING RESTRICTED: domain farm\.com/);
    assert.match(open.text, /31 in 24h/);
    assert.match(open.text, /2026-10-31 00:00 UTC/);
    assert.match(open.text, /Domain hold active; Paid usable/);
    const ended = renderCard("signup:farm.com", {
        ...r.actions[0].incident,
        info: { ...incident.info, hold: "released" },
    });
    assert.match(ended.text, /DOMAIN HOLD RELEASED/);
    assert.match(ended.text, /Lasted 2 min/);
    assert.equal(ended.color, 0x639922);
});

test("a burst card says the domain is held and shows how to release it", () => {
    const card = (hold) =>
        renderCard(
            "signup:farm.com",
            {
                kind: "SIGNUP_BURST",
                openedAt: 0,
                info: {
                    kind: "SIGNUP_BURST",
                    domain: "farm.com",
                    accounts: 31,
                    since: 0,
                    hold,
                },
            },
            { now: 0 },
        ).text;
    assert.match(card("held"), /QUEST SPENDING RESTRICTED: domain farm\.com/);
    assert.match(card("held"), /Domain hold active; Paid usable/);
    assert.match(
        card("held"),
        /kv key put --binding SETUP_HOLDS --env production --remote 'release:farm\.com' released/,
    );
    assert.match(card("released"), /RELEASED: domain farm\.com/);
    assert.match(card("released"), /released by a maintainer/);
    assert.doesNotMatch(card("released"), /kv key put/);
});

test("release commands clear existing accounts and reject unsafe domains", () => {
    const commands = releaseCommands("farm.com").join("\n");
    assert.match(commands, /release:farm\.com/);
    assert.match(commands, /UPDATE user SET quest_pollen_restricted = 0/);
    assert.match(commands, /lower\(email\) LIKE '%@farm\.com'/);
    assert.match(commands, /lower\(email\) LIKE '%\.farm\.com'/);
    assert.doesNotMatch(
        releaseCommands("a';rm -rf ~;'.com").join("\n"),
        /rm -rf/,
    );
});

test("heartbeat stays quiet while infra-watch checks", () => {
    const r = heartbeat({}, 1000 * MIN, 1002 * MIN);
    assert.equal(r.post, undefined);
    assert.equal(r.edit, undefined);
    assert.deepEqual(r.state, {});
});

test("heartbeat opens one card with a ping when checks stop, then waits", () => {
    const last = 1000 * MIN;
    const r = heartbeat({}, last, last + STALE_MS);
    assert.equal(r.post.ping, true);
    assert.equal(r.post.color, 0xe24b4a);
    assert.match(r.post.text, /DOWN: infra-watch/);
    assert.match(r.post.text, /no completed check for 10\+ min/);
    // "open since" counts from the last completed check, live in Discord.
    assert.match(r.post.text, new RegExp(`detected <t:${last / 1000}:R>`));
    // No reminders: hours later, still nothing new while the card is open.
    const open = { incident: { ...r.state.incident, messageId: "m1" } };
    const later = heartbeat(open, last, last + 5 * 60 * MIN);
    assert.equal(later.post, undefined);
    assert.equal(later.edit, undefined);
    assert.deepEqual(later.state, open);
});

test("heartbeat says so when /health doesn't answer at all", () => {
    const r = heartbeat({}, null, 5000 * MIN);
    assert.equal(r.post.ping, true);
    assert.match(r.post.text, /\/health unreachable/);
    assert.equal(r.state.incident.openedAt, 5000 * MIN);
});

test("heartbeat closes the same card when checks resume", () => {
    const last = 1000 * MIN;
    const { state } = heartbeat({}, last, last + STALE_MS);
    const open = { incident: { ...state.incident, messageId: "m1" } };
    const r = heartbeat(open, last + 47 * MIN, last + 48 * MIN);
    assert.equal(r.post, undefined);
    assert.equal(r.edit.id, "m1");
    assert.equal(r.edit.card.color, 0x639922);
    assert.equal(r.edit.card.ping, true);
    assert.match(plain(r.edit.card.text), /RECOVERED: infra-watch/);
    assert.equal(r.edit.card.text.split("\n").at(-1), "### ⏱️ Lasted 47 min");
    assert.doesNotMatch(r.edit.card.text, /open since/);
    assert.deepEqual(r.state, {});
});

// --- legacy bridges ----------------------------------------------------------

// A pipe row, as live on 2026-10-31: the text bridge's last hour and medians.
const bridge = (extra = {}) => ({
    bridge: "text",
    last_hour_requests: 10515,
    last_hour_success: 90.3,
    median_requests: 10790,
    median_success: 97.4,
    last_hour_top_error: [400],
    degraded: 0,
    ...extra,
});

test("a legacy bridge is down when the pipe says so, then judged by its old medians", () => {
    assert.deepEqual(legacyDown([bridge()]), {});
    const down = bridge({ last_hour_requests: 40, degraded: 1 });
    const found = legacyDown([down]);
    assert.equal(found["legacy:text"].kind, "LEGACY_DOWN");
    const { state } = step({}, found, 1000 * MIN);
    // Days later the outage is its own median, so the pipe no longer says
    // degraded: against the medians it started with, it still is.
    const later = bridge({
        last_hour_requests: 40,
        median_requests: 60,
        degraded: 0,
    });
    const still = legacyDown([later], state.open)["legacy:text"];
    assert.equal(still.median_requests, 10790);
    // No traffic in the whole window drops the row: still down.
    assert.deepEqual(Object.keys(legacyDown([], state.open)), ["legacy:text"]);
    // Back above half of those medians: recovered.
    const back = bridge({ last_hour_requests: 5400, median_requests: 60 });
    assert.deepEqual(legacyDown([back], state.open), {});
});

test("a legacy bridge card gives the last hour against its medians and pings", () => {
    const found = legacyDown([
        bridge({
            last_hour_success: 12.5,
            last_hour_top_error: [402],
            degraded: 1,
        }),
    ]);
    const { state } = step({}, found, 1000 * MIN);
    const card = renderCard("legacy:text", state.open["legacy:text"], {
        now: 1000 * MIN,
    });
    assert.equal(card.ping, true);
    assert.equal(card.color, 0xd85a30);
    const text = plain(card.text);
    assert.match(text, /DEGRADED: legacy text bridge/);
    assert.match(text, /REQS {4}10515 last hour, median 10790/);
    assert.doesNotMatch(text, /%/);
    assert.match(text, /WHY {5}top error 402/);
    // Requests down, success fine: no top error to blame.
    const quiet = legacyDown([bridge({ last_hour_requests: 40, degraded: 1 })]);
    const opened = step({}, quiet, 1000 * MIN).state.open["legacy:text"];
    assert.doesNotMatch(renderCard("legacy:text", opened).text, /WHY/);
});

test("a job is stale past its table's max age, after 3 checks, pinging as the table says", () => {
    const rows = [
        { source: "error_event", age_seconds: 15 * 60 },
        { source: "product_event", age_seconds: 15 * 60 + 1 },
        { source: "d1_copy", age_seconds: 7 * 60 * 60 },
        { source: "unknown", age_seconds: 1e9 },
    ];
    const found = jobsStale(rows);
    assert.deepEqual(Object.keys(found), [
        "stale:product_event",
        "stale:d1_copy",
    ]);
    let state = {};
    for (let i = 1; i <= CONFIRM_CHECKS; i++) {
        const next = step(state, found, i * MIN);
        assert.equal(next.actions.length, i < CONFIRM_CHECKS ? 0 : 2);
        state = next.state;
    }
    const ping = (key) => renderCard(key, state.open[key], { now: 0 });
    const feed = ping("stale:product_event");
    assert.equal(feed.ping, true);
    assert.match(plain(feed.text), /┌─ STALE: Enter feed \(product_event\) ─/);
    assert.match(plain(feed.text), /NEWEST {2}15 min old/);
    const copy = ping("stale:d1_copy");
    assert.equal(copy.ping, false);
    assert.match(plain(copy.text), /NEWEST {2}7 h 00 min old/);
    assert.match(plain(copy.text), /MAX {5}6 h 00 min/);
    // A source with no row in the pipe's day.
    const empty = jobsStale([{ source: "error_event", age_seconds: 1.8e9 }]);
    const card = renderCard(
        "stale:error_event",
        { kind: "JOB_STALE", openedAt: 0, info: empty["stale:error_event"] },
        { now: 0 },
    );
    assert.match(plain(card.text), /none in the last day/);
});

test("GPU pool counts flag capacity below the expected fleet and allow replacements", () => {
    const found = gpuPoolsMissing({ flux: [], zimage: [{}], sana: [{}] });
    assert.deepEqual(Object.keys(found), ["gpu:flux", "gpu:sana"]);
    assert.deepEqual(found["gpu:sana"], {
        kind: "GPU_MISSING",
        pool: "sana",
        active: 1,
        expected: 2,
    });
    assert.deepEqual(
        gpuPoolsMissing({ flux: [{}], zimage: [{}], sana: [{}, {}, {}] }),
        {},
    );
});

// The staging gen Worker on 11 Dec 2026: kills from 16:06 to 16:11 UTC, and
// one more at 16:57.
const kill = (minute, kills = 1, worker = "pollinations-gen-production") => ({
    at: Date.UTC(2026, 11, 11, 16, minute),
    worker,
    version: "v1",
    kills,
});

test("a first memory kill opens an orange card; three within 10 minutes make it red", () => {
    assert.deepEqual(memoryKills([]), {});
    const lone = memoryKills([kill(57)]);
    assert.deepEqual(lone, {
        "memory:pollinations-gen-production": {
            kind: "MEMORY_EXCEEDED",
            worker: "pollinations-gen-production",
            kills: 1,
            severe: false,
            versions: ["v1"],
            lastAt: Date.UTC(2026, 11, 11, 16, 57),
        },
    });
    const r = step({}, lone, 1);
    assert.deepEqual(
        r.actions.map((a) => `${a.type} ${a.key}`),
        ["open memory:pollinations-gen-production"],
    );
    const [[key, incident]] = Object.entries(r.state.open);
    const card = renderCard(key, incident);
    assert.ok(card.ping);
    assert.equal(card.color, 0xd85a30);
    assert.match(plain(card.text), /┌─ OUT OF MEMORY: gen Worker ─/);
    assert.match(plain(card.text), /KILLED {2}1 invocation in 30 min/);
    assert.match(plain(card.text), /VERSION v1/);

    // Three spread over more than 10 minutes stay orange.
    const spread = memoryKills([kill(30), kill(41), kill(52)]);
    assert.equal(spread["memory:pollinations-gen-production"].severe, false);
    // 16:06 to 16:11, and another Worker's own lone kill.
    const found = memoryKills([
        kill(6),
        kill(9),
        kill(11),
        kill(8, 1, "pollinations-enter-production"),
    ]);
    const gen = found["memory:pollinations-gen-production"];
    assert.equal(gen.kills, 3);
    assert.equal(gen.severe, true);
    assert.equal(found["memory:pollinations-enter-production"].severe, false);
    const red = renderCard("memory:pollinations-gen-production", {
        kind: "MEMORY_EXCEEDED",
        openedAt: 0,
        info: gen,
    });
    assert.equal(red.color, 0xe24b4a);
    assert.match(plain(red.text), /3 or more within 10 minutes/);
});

test("an account refused at the limit is locked out only with 5 old holds; three such accounts are red", () => {
    const account = (user_id, holds) => ({
        user_id,
        refusals: 40,
        holds,
        oldest: Date.UTC(2026, 11, 11, 16, 11) / 1000,
    });
    // Busy accounts: refused, but their holds are requests still running.
    assert.deepEqual(lockedOut([account("busy", 0), account("slow", 4)]), {});
    const one = lockedOut([account("busy", 0), account("stuck", 5)]);
    assert.equal(one.lockout.severe, false);
    assert.deepEqual(
        one.lockout.accounts.map((a) => a.user_id),
        ["stuck"],
    );
    const r = step({}, one, 1);
    const card = renderCard("lockout", r.state.open.lockout);
    assert.ok(card.ping);
    assert.equal(card.color, 0xd85a30);
    const text = plain(card.text);
    assert.match(text, /┌─ POSSIBLE LOCKOUT: paid request limit ─/);
    assert.match(text, /USER {5}stuck/);
    assert.match(text, /5 holds since 16:11 UTC/);
    const many = lockedOut(["a", "b", "c", "d"].map((id) => account(id, 5)));
    assert.equal(many.lockout.severe, true);
    const red = renderCard("lockout", {
        kind: "LOCKOUT",
        openedAt: 0,
        info: many.lockout,
    });
    assert.equal(red.color, 0xe24b4a);
    assert.match(plain(red.text), /ACCOUNTS 4 refused every paid request/);
    assert.match(plain(red.text), /\+1 more/);
});

test("rolling memory counts keep the peak, escalation and recovery without counting unchanged polls", () => {
    const key = "memory:pollinations-gen-production";
    let state = {};
    const check = (minute, rows) => {
        const r = step(
            state,
            memoryKills(rows),
            Date.UTC(2026, 11, 11, 16, minute),
        );
        state = r.state;
        return r.actions[0];
    };
    check(3, [kill(3, 2)]);
    check(4, [kill(3, 2)]);
    check(6, [kill(3, 2), kill(6)]);
    check(9, [kill(3, 2), kill(6), kill(7), kill(9)]);
    check(34, [kill(6), kill(7), kill(9)]);
    check(38, [kill(9)]);
    const closed = check(39, []).incident;
    const card = renderCard(key, closed);
    const text = plain(card.text);
    assert.equal(card.color, 0x639922);
    assert.match(text, /RECOVERED: gen Worker/);
    assert.match(text, /PEAK +5 invocations in 30 min/);
    assert.match(text, /VERSION v1/);
    assert.match(
        text,
        /Incident updates.*🟠 .*Detected.*🔴 .*Escalated.*5 invocations.*Easing.*🟢 .*Recovered.*Lasted 36 min/s,
    );
    assert.deepEqual(
        closed.timeline.map((entry) => entry.state),
        ["Detected", "Escalated", "Updated", "Easing"],
    );
});

test("extended incidents bound the stored timeline and keep the peak and final recovery on Discord", () => {
    let state = {};
    for (let i = 0; i < 80; i++)
        state = step(state, memoryKills([kill(i, 80 - i)]), i * 60000).state;
    const closed = step(state, {}, 90 * 60000).actions[0].incident;
    const card = renderCard("memory:pollinations-gen-production", closed);
    assert.ok(card.text.length <= 4096);
    assert.ok(closed.timeline.length <= 12);
    assert.match(
        plain(card.text),
        /80 invocations.*Earlier updates omitted.*Recovered.*No memory failures/s,
    );
});

test("lockout recovery shows the peak after fewer accounts are affected", () => {
    let state = {};
    for (const [minute, count] of [1, 3, 1, 0].entries()) {
        const rows = Array.from({ length: count }, (_, i) => ({
            user_id: `example-${i}`,
            holds: 5,
            refusals: 8,
            oldest: 1,
        }));
        const r = step(state, lockedOut(rows), minute * 60000);
        state = r.state;
        if (!count) {
            const card = renderCard("lockout", r.actions[0].incident);
            assert.match(
                plain(card.text),
                /PEAK +3 suspected lockouts at once.*example-2.*Detected.*Escalated.*24 refusals.*Easing.*Recovered.*Lasted 3 min/s,
            );
        }
    }
});

test("compact paid requests distinguish the hold, detection, refusal window and recovery", () => {
    const found = (refusals) => lockedOut([{ oldest: 60, holds: 5, refusals }]);
    const opened = step({}, found(23), 20 * MIN);
    const peak = step(opened.state, found(44), 32 * MIN);
    const active = compactCard("lockout", peak.state.open.lockout, {
        now: 32 * MIN,
    });
    assert.equal(active.title, "Paid requests · Concurrency limit");
    assert.match(active.text, /^Degraded · 12 min ongoing/);
    assert.match(
        active.text,
        /<t:60:t> · Oldest hold began\n<t:1200:t> · Possible lockout detected\n<t:1920:t> · 44 refusals in 30 min$/,
    );
    const easing = step(peak.state, found(15), 35 * MIN);
    const closed = step(easing.state, {}, 62 * MIN).actions[0].incident;
    const final = compactCard("lockout", closed);
    assert.match(final.text, /Recovered · 42 min/);
    assert.match(
        final.text,
        /<t:1920:t> · Peak of 44 refusals in 30 min\n<t:3720:t> · Lockout alert cleared$/,
    );
});

test("compact model cards retain the successful fallback and the earlier severity after recovery", () => {
    const route = (provider, attempts, failures) => ({
        provider,
        attempts,
        failures,
        fallback: provider !== "a",
    });
    const recovered = {
        at: 10 * MIN,
        requests: 20,
        failures: 0,
        state: "Recovered",
        routes: [route("a", 20, 0)],
    };
    const card = (routes, failures = 0) =>
        compactCard(
            "model:a/model",
            opened({
                closedAt: recovered.at,
                openedAt: 5 * MIN,
                timeline: [
                    {
                        at: 5 * MIN,
                        requests: 20,
                        failures,
                        state: "Detected",
                        routes,
                    },
                    recovered,
                ],
            }),
        ).text;
    const saved = card([route("a", 20, 8), route("b", 8, 0), route("c", 0, 0)]);
    assert.match(
        saved,
        /^\*\*0\/40 requests failed\*\*.*🟡 .*Fallback succeeded.*Primary .*8\/20 failed.*Fallback 1 .*8\/8 succeeded.*Recovered/s,
    );
    assert.doesNotMatch(saved, /🔴|Fallback 2/);
    const retried = card([
        route("a", 20, 8),
        route("b", 8, 3),
        route("c", 3, 0),
    ]);
    assert.match(
        retried,
        /0\/40 requests failed.*🟡 .*Fallback succeeded.*Fallback 1 .*3\/8 failed.*Fallback 2 .*3\/3 succeeded/s,
    );
    assert.doesNotMatch(retried, /🔴/);
    const failed = card(
        [route("a", 20, 8), route("b", 8, 3), route("c", 3, 2)],
        2,
    );
    assert.match(
        failed,
        /2\/40 requests failed.*🔴 .*10% failed.*Worst.*Fallback 2 .*2\/3 failed.*Recovered/s,
    );
    for (const text of [saved, retried, failed]) {
        assert.equal(text.match(/Recovered/g).length, 1);
        assert.match(
            text.split("\n").at(-1),
            /^🟢 <t:600:t> .*Recovered in 5 min$/,
        );
        assert.doesNotMatch(text, /Worst sample|Customer errors/);
        assert.equal(text.match(/Primary/g).length, 1);
    }
    assert.equal(failed.match(/🔴/g).length, 1);
});

test("compact cards keep fallback numbering when the first fallback is unused", () => {
    const incident = opened({
        timeline: [
            {
                ...sample,
                failures: 0,
                routes: [
                    sample.routes[0],
                    { ...sample.routes[1], attempts: 0, failures: 0 },
                    { ...sample.routes[2], attempts: 15, failures: 0 },
                ],
            },
        ],
    });
    const card = compactCard("model:a/model", incident);
    assert.equal(card.title, "a/model");
    assert.doesNotMatch(card.text, /🟡|a\/model/);
    assert.match(card.text, /^Degraded.*Fallback 2 .*15\/15 succeeded/s);
    assert.doesNotMatch(card.text, /Fallback 1/);
});

test("every failing window has its own routes, including successful fallback attempts", () => {
    const timeline = [
        sample,
        {
            ...sample,
            at: 65 * MIN,
            state: "Improving",
            failures: 1,
            routes: [
                { provider: "b", attempts: 40, failures: 3 },
                { provider: "c", attempts: 3, failures: 1, fallback: true },
            ],
        },
        {
            ...sample,
            at: 70 * MIN,
            failures: 0,
            routes: [
                { provider: "d", attempts: 40, failures: 2 },
                { provider: "e", attempts: 2, failures: 0, fallback: true },
            ],
        },
        {
            ...sample,
            at: 75 * MIN,
            state: "Recovered",
            failures: 0,
            routes: [{ provider: "f", attempts: 40, failures: 0 }],
        },
    ];
    const { text } = compactCard(
        "model:a/model",
        opened({ timeline, closedAt: 75 * MIN }),
    );
    assert.match(text, /6\/160 requests failed/);
    const [, first, second, rescued, recovered] = text.split("\n\n");
    assert.match(
        first,
        /🔴 .*Worst\n　Primary .*azure.*15\/40 failed\n　Fallback 1 .*aws.*5\/15 failed/,
    );
    assert.match(
        second,
        /^🔴 .*Improving\n　Primary .*3\/40 failed\n　Fallback 1 .*1\/3 failed/,
    );
    assert.match(
        rescued,
        /^🟡 .*Fallback succeeded\n　Primary .*2\/40 failed\n　Fallback 1 .*2\/2 succeeded/,
    );
    assert.match(recovered, /^🟢 [^\n]*Recovered in 15 min$/);
});

test("long route histories keep the worst window and recovery within one Discord description", () => {
    const timeline = Array.from({ length: 12 }, (_, i) => ({
        ...sample,
        at: (60 + 5 * i) * MIN,
        failures: i === 4 ? 15 : 1,
        routes: sample.routes.map((r) => ({
            ...r,
            provider: r.provider.repeat(60),
        })),
    }));
    timeline.push({
        at: 120 * MIN,
        state: "Recovered",
        failures: 0,
        requests: 40,
    });
    const { text } = compactCard(
        "model:a/model",
        opened({ timeline, closedAt: 120 * MIN }),
    );
    assert.ok(text.length <= 4096);
    assert.match(text, /samples omitted/);
    assert.match(text, /🔴 .*15\/40.*Worst.*🟢 .*Recovered in 1 h 00 min$/s);
});

test("a real customer failure never rounds to zero percent", () => {
    const incident = opened({
        timeline: [{ ...sample, requests: 500, failures: 1 }],
    });
    const card = compactCard("model:a/model", incident);
    assert.match(card.text, /<1% failed.*1\/500/);
    assert.equal(card.color, 0xe24b4a);
});
