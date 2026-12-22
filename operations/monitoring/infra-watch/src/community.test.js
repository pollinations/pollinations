import assert from "node:assert/strict";
import { test } from "node:test";
import {
    answerFormat,
    decision,
    fallbackKey,
    filteredModels,
    incidents,
    listingChanges,
    mismatchKey,
    noSuccessWarnings,
    reported,
    servedName,
    servedStreaks,
    streamKey,
} from "./community.js";
import { nextProbeAt, recordProbe } from "./probes.js";

const NOW = Date.parse("2026-11-01T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const model = (name, extra) => ({
    name,
    community: true,
    category: "text",
    ...extra,
});
const ERROR = "stream is missing [DONE]";
// A model's last probe, broken, an hour ago; twice: the one before too.
const broke = (extra) => ({
    lastAt: NOW - HOUR,
    at: NOW - HOUR,
    status: "PROTOCOL",
    protocolError: ERROR,
    ...extra,
});
const twice = (extra) => broke({ before: broke(), ...extra });
// Broken now, after its own answer passed the probe before.
const fresh = (model, extra) =>
    broke({ before: { status: 200, modelUsed: model }, ...extra });
const cycle = (input) =>
    incidents({
        catalog: [],
        rows: [],
        schedule: {},
        quiet: {},
        listings: null,
        now: NOW,
        ...input,
    });
const find = (input) => cycle(input).found;
const brief = (found) => found.map((i) => `${i.kind} ${i.model ?? i.models}`);
// The agent's answer: the same line for every incident.
const lines = (found, text = "Line.") =>
    JSON.stringify(Object.fromEntries(found.map((i) => [i.id, text])));

test("a broken stream is its owner's at the second in a row on the model's own answers", () => {
    const names = ["a", "b", "c", "d", "e", "f"].map((n) => `community/o/${n}`);
    const found = find({
        catalog: [
            ...names.map((n) => model(n)),
            model("community/o/agent", { agent: true }),
        ],
        schedule: {
            "community/o/a": twice(),
            // Once: the probe before passed.
            "community/o/b": broke({ before: { status: 200 } }),
            // Two different errors.
            "community/o/c": twice({
                protocolError: "stream contained invalid JSON",
            }),
            // The one before was a fallback's answer, not the model's.
            "community/o/d": broke({
                before: broke({ modelUsed: "community/o/f" }),
            }),
            // Now a fallback answered.
            "community/o/e": twice({ modelUsed: "community/o/f" }),
            "community/o/agent": twice(),
            // Not in the catalog.
            "community/o/gone": twice(),
        },
    });
    assert.deepEqual(found, [
        {
            id: "1",
            kind: "stream",
            to: "community",
            model: "community/o/a",
            error: ERROR,
            owners: ["o"],
            quiet: [streamKey("community/o/a", ERROR)],
        },
    ]);
});

test("a failure from before these cards shipped never counts toward a ping", () => {
    const name = "community/o/a";
    const failure = { status: 502, modelUsed: name };
    const pings = (s) =>
        find({ catalog: [model(name)], schedule: { [name]: s } }).length;
    // As saved then, with no `at`.
    const old = { ...failure, lastAt: NOW - DAY, before: failure };
    const first = recordProbe(old, { ...failure, timestamp: NOW - HOUR });
    const second = recordProbe(first, { ...failure, timestamp: NOW });
    assert.deepEqual([old, first, second].map(pings), [0, 0, 1]);
});

// A probe that failed with `status`, an hour ago; twice: the one before too.
const failedTwice = (status, extra) => ({
    lastAt: NOW - HOUR,
    status,
    before: { at: NOW - 25 * HOUR, status },
    ...extra,
});

test("a server error, a timeout or an invalid answer twice in a row is its owner's too", () => {
    const found = find({
        catalog: [
            ...["a", "b", "c", "d", "e"].map((n) => model(`community/o/${n}`)),
            model("community/o/img", { category: "image" }),
        ],
        schedule: {
            "community/o/a": failedTwice(502),
            "community/o/b": failedTwice("ERR"),
            "community/o/c": failedTwice("INVALID"),
            "community/o/img": failedTwice("INVALID"),
            // Gen refused the probe: nothing of the model.
            "community/o/d": failedTwice(429),
            // Two different errors.
            "community/o/e": failedTwice(503, {
                before: { at: NOW - 25 * HOUR, status: 502 },
            }),
        },
    });
    assert.deepEqual(
        found.map((i) => [i.kind, i.model, i.error, i.owners]),
        [
            ["stream", "community/o/a", "HTTP 502", ["o"]],
            ["stream", "community/o/b", "no answer in time", ["o"]],
            [
                "stream",
                "community/o/c",
                "answer without the requested text",
                ["o"],
            ],
            [
                "stream",
                "community/o/img",
                "answer without a valid image",
                ["o"],
            ],
        ],
    );
    // Its card says what failed.
    const { text } = decision(lines([found[0]]), [found[0]]).community[0];
    assert.match(text, /MODEL\s+o\/a[\s\S]*ERROR\s+HTTP 502/);
    // Told, it waits a day and a probe after the telling, like a stream.
    const key = streamKey("community/o/a", "HTTP 502");
    const input = {
        catalog: [model("community/o/a")],
        schedule: {
            "community/o/a": failedTwice(502, { lastAt: NOW - 3 * DAY }),
        },
    };
    assert.deepEqual(find({ ...input, quiet: { [key]: NOW - 2 * DAY } }), []);
    assert.equal(find({ ...input, quiet: { [key]: NOW - 4 * DAY } }).length, 1);
});

test("one server error on 3 owners' working models, text or image, is the maintainers' only", () => {
    const shared = ["community/a/x", "community/b/y", "community/c/z"];
    for (const category of ["text", "image"]) {
        const found = find({
            catalog: shared.map((n) => model(n, { category })),
            schedule: Object.fromEntries(
                shared.map((n) => [
                    n,
                    {
                        lastAt: NOW - HOUR,
                        status: category === "image" ? "INVALID" : 502,
                        before: { status: 200, modelUsed: n },
                    },
                ]),
            ),
        });
        assert.deepEqual(
            found.map((i) => [i.kind, i.to, i.models, i.owners]),
            [["shared", "maintainers", shared, []]],
        );
    }
});

test("a told broken stream stays quiet for a day, per model and error", () => {
    const input = {
        catalog: [model("community/o/a")],
        schedule: { "community/o/a": twice() },
    };
    const key = streamKey("community/o/a", ERROR);
    assert.deepEqual(find({ ...input, quiet: { [key]: NOW - DAY + 1 } }), []);
    assert.equal(find({ ...input, quiet: { [key]: NOW - DAY } }).length, 1);
    // Another error told doesn't quiet this one.
    const other = streamKey("community/o/a", "stream contained invalid JSON");
    assert.equal(find({ ...input, quiet: { [other]: NOW } }).length, 1);
    // Past its quiet day, it waits for a probe after the telling.
    const stale = {
        catalog: input.catalog,
        schedule: { "community/o/a": twice({ lastAt: NOW - 3 * DAY }) },
    };
    assert.deepEqual(find({ ...stale, quiet: { [key]: NOW - 2 * DAY } }), []);
});

test("one broken stream on 3 owners' working models within 4 hours is the maintainers', and none of the owners'", () => {
    const shared = ["community/a/x", "community/b/y", "community/c/z"];
    const input = {
        catalog: shared.map((n) => model(n)),
        schedule: Object.fromEntries(shared.map((n) => [n, fresh(n)])),
    };
    assert.deepEqual(find(input), [
        {
            id: "1",
            kind: "shared",
            to: "maintainers",
            error: ERROR,
            models: shared,
            owners: [],
            quiet: shared.map((n) => streamKey(n, ERROR)),
        },
    ]);
    // Told: nothing for the maintainers again, still nothing for the owners.
    const quiet = Object.fromEntries(
        shared.map((n) => [streamKey(n, ERROR), NOW]),
    );
    assert.deepEqual(find({ ...input, quiet }), []);
    // A fourth owner's model joins it: told again whole, so the card counts
    // every model it calls gen's.
    const four = [...shared, "community/d/w"];
    const joined = find({
        catalog: four.map((n) => model(n)),
        schedule: Object.fromEntries(four.map((n) => [n, fresh(n)])),
        quiet,
        pending: cycle(input).pending,
    });
    assert.deepEqual(
        joined.map((i) => [i.models, i.quiet]),
        [[four, four.map((n) => streamKey(n, ERROR))]],
    );
    // Two owners: not gen's, and once is not yet any owner's.
    const two = ["community/a/x", "community/a/w", "community/b/y"];
    assert.deepEqual(
        find({
            catalog: two.map((n) => model(n)),
            schedule: Object.fromEntries(two.map((n) => [n, fresh(n)])),
        }),
        [],
    );
    // Probed over 4 hours ago: not at once.
    const old = Object.fromEntries(
        shared.map((n) => [n, fresh(n, { lastAt: NOW - 5 * HOUR })]),
    );
    assert.deepEqual(find({ ...input, schedule: old }), []);
});

test("3 owners' models broken alike but not working before are never gen's", () => {
    // 2026-11-01: the first probes found 3 owners' endpoints that had sent
    // no token usage for over a week, and called it gen's.
    const owners = ["community/a/x", "community/b/y", "community/c/z"];
    const catalog = owners.map((n) => model(n));
    const first = Object.fromEntries(owners.map((n) => [n, broke()]));
    assert.deepEqual(find({ catalog, schedule: first }), []);
    // Broken again: each owner's own.
    const again = Object.fromEntries(owners.map((n) => [n, twice()]));
    assert.deepEqual(
        brief(find({ catalog, schedule: again })),
        owners.map((n) => `stream ${n}`),
    ); // Passing before only through a fallback proves nothing of their own.
    const rescued = Object.fromEntries(
        owners.map((n) => [
            n,
            broke({ before: { status: 200, modelUsed: "community/o/f" } }),
        ]),
    );
    assert.deepEqual(find({ catalog, schedule: rescued }), []);
    // A shared incident saved under the old rule, its quiet over: dropped.
    assert.deepEqual(
        find({
            catalog,
            schedule: first,
            pending: {
                [`shared ${ERROR}`]: {
                    kind: "shared",
                    error: ERROR,
                    probes: Object.fromEntries(
                        owners.map((n) => [n, NOW - HOUR]),
                    ),
                },
            },
        }),
        [],
    );
});

const PUBLIC = "community/o/public";
const leaning = (rescued, successes, extra) => [
    {
        model: "community/o/m",
        is_rollup: 1,
        status_2xx: successes,
        fallback_rescues: rescued,
        ...extra,
    },
    {
        model: "community/o/m",
        is_rollup: 0,
        fallback_used: true,
        model_used: PUBLIC,
        fallback_rescues: rescued - 2,
    },
    {
        model: "community/o/m",
        is_rollup: 0,
        fallback_used: true,
        model_used: "community/x/hidden",
        fallback_rescues: 2,
    },
];

test("a fallback notice from 10 rescues and 25% of successes, private fallbacks unnamed", () => {
    const catalog = [model("community/o/m"), model(PUBLIC)];
    const [notice] = find({ catalog, rows: leaning(10, 40) });
    assert.deepEqual(notice, {
        id: "1",
        kind: "fallback",
        to: "community",
        model: "community/o/m",
        snapshots: [
            {
                from: new Date(NOW - 4 * HOUR).toISOString(),
                to: new Date(NOW).toISOString(),
                rescued: 10,
                successes: 40,
                via: [
                    { model: PUBLIC, rescued: 8 },
                    { model: "private", rescued: 2 },
                ],
            },
        ],
        owners: ["o"],
        quiet: [
            fallbackKey("community/o/m", PUBLIC),
            fallbackKey("community/o/m", "community/x/hidden"),
        ],
    });
    assert.deepEqual(find({ catalog, rows: leaning(9, 36) }), []);
    assert.deepEqual(find({ catalog, rows: leaning(10, 41) }), []);
});

test("two private fallbacks of one model are both kept, each unnamed", () => {
    const rows = [
        {
            model: "community/o/m",
            is_rollup: 1,
            status_2xx: 40,
            fallback_rescues: 30,
        },
        ...["community/x/a", "community/x/b"].map((used, i) => ({
            model: "community/o/m",
            is_rollup: 0,
            fallback_used: true,
            model_used: used,
            fallback_rescues: [25, 5][i],
        })),
    ];
    const [notice] = find({ catalog: [model("community/o/m")], rows });
    assert.deepEqual(notice.snapshots[0].via, [
        { model: "private", rescued: 25 },
        { model: "private", rescued: 5 },
    ]);
});

test("a told fallback stays quiet for a week, per model and fallback", () => {
    const catalog = [model("community/o/m"), model(PUBLIC)];
    const key = fallbackKey("community/o/m", PUBLIC);
    const [notice] = find({
        catalog,
        rows: leaning(10, 40),
        quiet: { [key]: NOW - 7 * DAY + 1 },
    });
    assert.deepEqual(notice.snapshots[0].via, [
        { model: "private", rescued: 2 },
    ]);
    const [later] = find({
        catalog,
        rows: leaning(10, 40),
        quiet: { [key]: NOW - 7 * DAY },
    });
    assert.equal(later.snapshots[0].via.length, 2);
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI codes start with ESC
const plain = (text) => text.replace(/\u001b\[[\d;]*m/g, "");

test("community cards fit a phone: long names continue on rows of their own, never cut", () => {
    // The listing posted on 2026-11-02, too wide for a phone.
    const changes = {
        newly: [
            ["Saauf/mistral-large-4", 66],
            ["CloudCompile/reflection-beam-free", 58],
            ["sharktide/inferenceport-ai-gpt-6-luna", 38],
            ["ZapGaming/mix-router", 40],
            ["chigwell/gpt-6.1-sol", 36],
        ].map(([m, health]) => ({ model: `community/${m}`, health })),
        back: [
            ["rekty/rekty-dev-4", 81],
            ["scriptsnsenses-sys/minimax-m3.1-flash-free", 86],
            ["Saauf/nemotron-3.5-super-vl", 100],
            ["Saauf/grok-4.20-fast", 90],
            [`${"o".repeat(39)}/${"m".repeat(120)}`, 90],
        ].map(([m, health]) => ({ model: `community/${m}`, health })),
    };
    const found = find({ listings: changes });
    const plan = decision(lines(found, "Changed."), found);
    // One card per owner.
    const boxes = plan.community.map((m) =>
        m.text.split("```")[1].split("\n").slice(1, -1),
    );
    assert.equal(boxes.length, 8);
    for (const line of boxes.flat())
        assert.ok([...plain(line)].length <= 49, line);
    // The longest title fits too.
    const broken = decision(JSON.stringify({ 1: "Broken." }), [
        {
            id: "1",
            kind: "stream",
            to: "community",
            model: "community/o/m",
            error: "stream returned an error event",
            owners: ["o"],
            quiet: [],
        },
    ]).community[0].text;
    for (const line of broken.split("```")[1].split("\n").slice(1, -1))
        assert.ok([...plain(line)].length <= 49, line);
    // Joined back, every name is whole.
    const text = boxes
        .map((box) =>
            box
                .map((l) =>
                    l
                        .slice(2, -2)
                        .trim()
                        .replace(/^(HIDDEN|BACK)\s+/, ""),
                )
                .join(""),
        )
        .join("\n");
    for (const m of [...changes.newly, ...changes.back])
        assert.ok(text.includes(m.model.replace(/^community\//, "")), m.model);
});

test("a card too long for a post names fewer models and counts the rest", () => {
    // Full-length ids with hyphens that end every other row early: five in
    // each list made a card no post could hold, so it was never posted.
    const list = (prefix, health) =>
        Array.from({ length: 55 }, (_, n) => ({
            model: `community/o-${"o".repeat(37)}/${prefix}${String(n).padStart(2, "0")}${"-".padEnd(39, "m").repeat(4).slice(0, 117)}`,
            health,
        }));
    const listings = { newly: list("n", 12), back: list("b", 34) };
    const { text } = decision(
        JSON.stringify({ 1: "s".repeat(250) }),
        find({ listings }),
    ).community[0];
    const more = [...text.matchAll(/…and (\d+) more/g)].map(([, n]) => +n);
    assert.ok(more[0] > 50 && more[1] > 50, more);
    // Each list's 55 models are named or counted.
    assert.deepEqual(
        [
            text.split("(12%)").length - 1 + more[0],
            text.split("(34%)").length - 1 + more[1],
        ],
        [55, 55],
    );
});

test("a no-success warning pings its publisher once, before its date, even across a rename", () => {
    const since = Math.floor((NOW - DAY) / 1000);
    const proxy = {
        id: "e1",
        model: "community/o/dead",
        declared: "m",
        visibility: "public",
        pending_visibility: null,
        hidden_at: since,
        hidden_reason: "no_success",
        hidden_by: "health",
    };
    const warnings = noSuccessWarnings([
        proxy,
        // Not warned: a private model, and an old monitor hide.
        { ...proxy, id: "e2", visibility: "private" },
        { ...proxy, id: "e3", hidden_by: "monitor" },
    ]);
    assert.deepEqual(warnings, [
        {
            id: "e1",
            model: "community/o/dead",
            since,
            unpublishAt: new Date((since + 7 * 86_400) * 1000).toISOString(),
        },
    ]);
    const [incident] = find({ warnings });
    assert.deepEqual(
        [incident.kind, incident.to, incident.owners],
        ["unpublish", "community", ["o"]],
    );
    const quiet = { [incident.quiet[0]]: NOW - HOUR };
    const renamed = noSuccessWarnings([
        { ...proxy, model: "community/o/renamed" },
    ]);
    assert.deepEqual(find({ warnings: renamed, quiet }), []);
    const due = noSuccessWarnings([
        { ...proxy, hidden_at: Math.floor((NOW - 7 * DAY) / 1000) },
    ]);
    assert.deepEqual(find({ warnings: due }), []);
    const { text } = decision(JSON.stringify({ 1: "Fix it." }), [incident])
        .community[0];
    assert.match(text, /PRIVATE ON/);
    assert.match(text, /My Models/);
});

test("reported names come from proxy listings, for the model's own answers", () => {
    const proxies = [{ model: "community/o/a", declared: "gpt-x" }];
    assert.deepEqual(
        reported(
            [
                {
                    model: "community/o/a",
                    modelUsed: "community/o/a",
                    servedModel: "y",
                },
                // A fallback's answer, an answer without a name, an unknown model.
                {
                    model: "community/o/a",
                    modelUsed: "community/o/b",
                    servedModel: "y",
                },
                { model: "community/o/a", modelUsed: "community/o/a" },
                {
                    model: "community/o/c",
                    modelUsed: "community/o/c",
                    servedModel: "y",
                },
            ],
            proxies,
        ),
        [{ model: "community/o/a", declared: "gpt-x", served: "y" }],
    );
});

test("listing changes ping each owner once, with only their models, and once a day", () => {
    const listings = {
        newly: [
            { model: "community/o/a", health: 40 },
            { model: "community/p/b", health: 30 },
            { model: "community/o/c", health: 20 },
        ],
        back: [{ model: "community/o/d", health: 95 }],
    };
    const found = find({ listings });
    assert.deepEqual(
        found.map((i) => [
            i.owners,
            i.newly.map((m) => m.model),
            i.back.length,
        ]),
        [
            [["o"], ["community/o/a", "community/o/c"], 1],
            [["p"], ["community/p/b"], 0],
        ],
    );
    const plan = decision(lines(found), found);
    assert.deepEqual(
        plan.community.map((m) => m.owners),
        [["o"], ["p"]],
    );
    assert.doesNotMatch(plan.community[0].text, /p\/b/);
    // Told today, a model's change isn't told again the same day.
    const quiet = Object.fromEntries(
        found[0].quiet.map((k) => [k, NOW - HOUR]),
    );
    assert.deepEqual(
        find({ listings, quiet }).map((i) => i.owners),
        [["p"]],
    );
});

test("listing changes are an incident only when something changed", () => {
    const changes = {
        filtered: 1,
        newly: [{ model: "community/o/a", health: 20 }],
        back: [],
    };
    assert.deepEqual(brief(find({ listings: changes })), [
        "listings undefined",
    ]);
    assert.deepEqual(
        find({ listings: { filtered: 1, newly: [], back: [] } }),
        [],
    );
});

test("the weekly eval's score gaps go to the maintainers once per run, in its first week", () => {
    const gap = (n) => ({
        model: `community/m/model-${n}`,
        rate: 0.13,
        twin: `model-${n}`,
        twinRate: 0.57,
    });
    const run = {
        id: "2026-10-26",
        date: "2026-10-26T03:00:00Z",
        gaps: [gap(1)],
    };
    const [gaps] = find({ evals: [run] });
    assert.equal(gaps.kind, "gaps");
    assert.equal(gaps.to, "maintainers");
    assert.deepEqual(gaps.owners, []);
    assert.deepEqual(gaps.quiet, ["gaps 2026-10-26"]);
    // Told: quiet for the rest of the run's week.
    assert.deepEqual(
        find({ evals: [run], quiet: { "gaps 2026-10-26": NOW - DAY } }),
        [],
    );
    // A run older than a week, or one without gaps, tells nothing.
    assert.deepEqual(
        find({ evals: [{ ...run, date: "2026-10-24T00:00:00Z" }] }),
        [],
    );
    assert.deepEqual(find({ evals: [{ ...run, gaps: [] }] }), []);
    assert.deepEqual(find({ evals: [] }), []);
    // A newer run doesn't hide an older one not delivered yet.
    const newer = { id: "2026-10-31", date: "2026-10-31T03:00:00Z", gaps: [] };
    assert.deepEqual(
        find({ evals: [newer, run] }).map((i) => i.run),
        ["2026-10-26"],
    );
    // Its card names up to 5 models like every card, links the run's
    // results for the rest, and says how to confirm.
    const many = {
        ...run,
        gaps: Array.from({ length: 25 }, (_, n) => gap(n + 1)),
    };
    const plan = decision(
        JSON.stringify({ 1: "Check it." }),
        find({ evals: [many] }),
    );
    assert.match(plan.maintainers[0].text, /COMMUNITY MODELS: SCORE GAP/);
    assert.match(plan.maintainers[0].text, /m\/model-1 13% vs model-1 57%/);
    assert.match(plan.maintainers[0].text, /m\/model-5 13%/);
    assert.doesNotMatch(plan.maintainers[0].text, /m\/model-6 /);
    assert.match(plan.maintainers[0].text, /…and 20 more/);
    assert.match(
        plan.maintainers[0].text,
        /github\.com\/pollinations\/pollinations\/blob\/evals\/data\/runs\/2026-10-26\.json/,
    );
    assert.match(plan.maintainers[0].text, /fingerprint\.js compare/);
    assert.deepEqual(plan.maintainers[0].owners, []);
    // The longest ids still fit one post, results link included.
    const longest = (n) => ({
        model: `community/${"o".repeat(39)}/${"m".repeat(117)}-${String(n).padStart(2, "0")}`,
        rate: 0.13,
        twin: `${"t".repeat(40)}/${"m".repeat(80)}`,
        twinRate: 0.57,
    });
    const big = decision(
        JSON.stringify({ 1: "Check it." }),
        find({
            evals: [
                {
                    ...run,
                    gaps: Array.from({ length: 25 }, (_, n) => longest(n)),
                },
            ],
        }),
    );
    assert.ok(big.maintainers[0].text.length <= 4096);
    assert.match(
        big.maintainers[0].text,
        /evals\/data\/runs\/2026-10-26\.json/,
    );
    // The link sits under the box, where Discord makes it clickable.
    assert.match(
        big.maintainers[0].text,
        /```\n\[Full results\]\(https:\/\/github\.com\/pollinations\/pollinations\/blob\/evals\/data\/runs\/2026-10-26\.json\)\n/,
    );
});

test("a shared failure keeps its models while they break the same way, even past 4 hours", () => {
    const shared = ["community/a/x", "community/b/y", "community/c/z"];
    const catalog = shared.map((n) => model(n));
    const schedule = Object.fromEntries(shared.map((n) => [n, fresh(n)]));
    const first = cycle({ catalog, schedule });
    // Undelivered and 5 hours on, with no new probe: still gen's.
    const later = cycle({
        catalog,
        schedule,
        pending: first.pending,
        now: NOW + 5 * HOUR,
    });
    assert.deepEqual(brief(later.found), [`shared ${shared}`]);
    // Told, it still keeps them from their owners while unprobed.
    const quiet = Object.fromEntries(
        shared.map((n) => [streamKey(n, ERROR), NOW]),
    );
    assert.deepEqual(
        cycle({
            catalog,
            schedule,
            quiet,
            pending: first.pending,
            now: NOW + 5 * HOUR,
        }).found,
        [],
    );
    // Probed again and broken the same way: still gen's, never their owners'.
    const reprobed = Object.fromEntries(
        shared.map((n) => [n, twice({ lastAt: NOW - 5 * HOUR })]),
    );
    assert.deepEqual(
        brief(
            cycle({ catalog, schedule: reprobed, pending: first.pending })
                .found,
        ),
        [`shared ${shared}`],
    );
});

test("a fallback notice is kept from when it qualifies until its fallbacks are told", () => {
    const catalog = [model("community/o/m"), model(PUBLIC)];
    const first = cycle({ catalog, rows: leaning(10, 40) });
    // Its rescues leave the 4-hour window: still pending.
    const later = cycle({ catalog, rows: [], pending: first.pending });
    assert.deepEqual(brief(later.found), ["fallback community/o/m"]);
    assert.equal(later.found[0].snapshots[0].rescued, 10);
    // Told: gone.
    const quiet = Object.fromEntries(
        later.found[0].quiet.map((key) => [key, NOW]),
    );
    const done = cycle({ catalog, rows: [], quiet, pending: later.pending });
    assert.deepEqual(done.found, []);
    assert.deepEqual(done.pending, {});
});

test("a shared failure keeps each model until that model stops breaking that way, whatever the others do", () => {
    const shared = ["community/a/x", "community/b/y", "community/c/z"];
    const catalog = shared.map((n) => model(n));
    const schedule = Object.fromEntries(shared.map((n) => [n, fresh(n)]));
    const first = cycle({ catalog, schedule });
    // x is probed again and passes: y and z have no new evidence, so they
    // stay the maintainers', not their owners'.
    const later = cycle({
        catalog,
        schedule: {
            ...schedule,
            "community/a/x": { lastAt: NOW, status: 200 },
        },
        pending: first.pending,
        now: NOW + 5 * HOUR,
    });
    assert.deepEqual(brief(later.found), [
        "shared community/b/y,community/c/z",
    ]);
});

test("a long gen outage stays the maintainers', told again after its quiet day, and never pings a publisher", () => {
    const shared = ["community/a/x", "community/b/y", "community/c/z"];
    const catalog = shared.map((n) => model(n));
    for (const delivered of [true, false]) {
        // Working a day ago, then broken alike from NOW for 54 hours, each
        // probed on its own backoff by the half-hourly cycle, again at +48h.
        const schedule = Object.fromEntries(
            shared.map((n) => [
                n,
                recordProbe(undefined, {
                    ok: true,
                    status: 200,
                    modelUsed: n,
                    timestamp: NOW - 24 * HOUR,
                }),
            ]),
        );
        const quiet = {};
        let pending = {};
        const told = [];
        for (let now = NOW; now <= NOW + 54 * HOUR; now += HOUR / 2) {
            for (const n of shared)
                if (now >= nextProbeAt(schedule[n]))
                    schedule[n] = recordProbe(schedule[n], {
                        ok: false,
                        status: "PROTOCOL",
                        protocolError: ERROR,
                        modelUsed: n,
                        timestamp: now,
                    });
            const result = cycle({ catalog, schedule, quiet, pending, now });
            pending = result.pending;
            for (const i of result.found) {
                told.push(`+${(now - NOW) / HOUR}h ${i.kind} ${i.models}`);
                if (delivered) for (const k of i.quiet) quiet[k] = now;
            }
        }
        // Delivered: told at the start and again each day on. Undelivered:
        // the maintainers' incident every cycle, with no publisher's on the
        // second broken probe at +48h.
        assert.deepEqual(
            told,
            delivered
                ? [
                      `+0h shared ${shared}`,
                      `+24h shared ${shared}`,
                      `+48h shared ${shared}`,
                  ]
                : Array.from(
                      { length: 109 },
                      (_, n) => `+${n / 2}h shared ${shared}`,
                  ),
        );
    }
});

test("a pending fallback notice names a fallback only if it is still public when told", () => {
    const first = cycle({
        catalog: [model("community/o/m"), model(PUBLIC)],
        rows: leaning(10, 40),
    });
    // The fallback is made private before the notice goes out.
    const [notice] = cycle({
        catalog: [model("community/o/m")],
        pending: first.pending,
    }).found;
    assert.deepEqual(
        notice.snapshots[0].via.map((v) => v.model),
        ["private", "private"],
    );
    // What the agent reads names it nowhere; only code's quiet keys keep it.
    const { owners, quiet, ...read } = notice;
    assert.doesNotMatch(JSON.stringify(read), /community\/o\/public/);
});

test("a new fallback joins an untold one instead of replacing it", () => {
    const OTHER = "community/o/other";
    const catalog = [model("community/o/m"), model(PUBLIC), model(OTHER)];
    const first = cycle({ catalog, rows: leaning(10, 40) });
    // A new window leans on another fallback; the first is still untold.
    const rows = leaning(12, 40).map((r) =>
        r.model_used === PUBLIC ? { ...r, model_used: OTHER } : r,
    );
    const [notice] = cycle({
        catalog,
        rows,
        pending: first.pending,
        now: NOW + 5 * HOUR,
    }).found;
    // Each window keeps its own numbers: never one total over both.
    assert.deepEqual(
        notice.snapshots.map(({ to, rescued, successes, via }) => ({
            to,
            rescued,
            successes,
            via,
        })),
        [
            {
                to: new Date(NOW).toISOString(),
                rescued: 10,
                successes: 40,
                via: [{ model: PUBLIC, rescued: 8 }],
            },
            {
                to: new Date(NOW + 5 * HOUR).toISOString(),
                rescued: 12,
                successes: 40,
                via: [
                    { model: OTHER, rescued: 10 },
                    { model: "private", rescued: 2 },
                ],
            },
        ],
    );
    assert.equal(notice.rescued, undefined);
});

test("a notice holds three fallbacks, the oldest; the rest wait for the next notice", () => {
    // Full-length ids with hyphens that end every other row early.
    const long = (tag) =>
        `community/o-${"o".repeat(35)}${tag}/${"-".padEnd(39, "m").repeat(4).slice(0, 120)}`;
    const m = long("mm");
    const vias = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => long(`v${n}`));
    const catalog = [m, ...vias].map((name) => model(name));
    // Three windows while delivery failed, three other fallbacks in each:
    // all nine in one card made it too long to post.
    const pending = Object.fromEntries(
        vias.map((via, n) => [
            fallbackKey(m, via),
            {
                kind: "fallback",
                model: m,
                via,
                rescued: 20 - n,
                total: 40,
                successes: 100,
                at: NOW - (3 - Math.floor(n / 3)) * 5 * HOUR,
            },
        ]),
    );
    const keys = (from, to) =>
        vias.slice(from, to).map((v) => fallbackKey(m, v));
    const first = cycle({ catalog, pending });
    const [notice] = first.found;
    assert.deepEqual(notice.quiet, keys(0, 3));
    assert.ok(
        decision(JSON.stringify({ [notice.id]: "s".repeat(250) }), first.found)
            .community[0],
    );
    // Told, the next oldest follow.
    const quiet = Object.fromEntries(notice.quiet.map((key) => [key, NOW]));
    const [next] = cycle({ catalog, quiet, pending: first.pending }).found;
    assert.deepEqual(next.quiet, keys(3, 6));
});

// --- served-model mismatches (the old monitor's duty 2d) ---

const FLASH = "community/o/flash";
const asked = (served, model = FLASH) => [
    { model, declared: "gemini-3-flash-preview", served },
];
// One cycle's probes, with FLASH in the catalog.
const read = (rows, seen) => servedStreaks(rows, seen, new Set([FLASH]));

test("names compare as the old monitor compared them", () => {
    assert.equal(
        servedName("Google/Gemini-3-Flash-Preview:free"),
        "gemini3flash",
    );
    assert.equal(servedName("claude-3-5-sonnet-20241022"), "claude35sonnet");
    assert.equal(servedName("gpt-4o-2024-08-06-latest"), "gpt4o");
    const agree = (declared, served) =>
        !read([{ model: FLASH, declared, served }])[FLASH];
    assert.ok(agree("gemini-3-flash-preview", "models/gemini-3-flash"));
    // One contains the other: a thinking variant of the same model agrees.
    assert.ok(agree("poe/DeepSeek-V4.1-Flash-T", "deepseek-v4.1-flash"));
    assert.ok(!agree("gemini-3-flash-preview", "llama-3.1-8b"));
    // Naming styles seen live on 2026-11-02: Fireworks' "5p3", a gateway's
    // trailing counter, separators. A router asked for "auto" reports the
    // model it picked.
    assert.ok(agree("glm-5.3", "accounts/fireworks/models/glm-5p3 - 12"));
    assert.ok(agree("qwen3.8-27b", "qwen-3.8-27b - 3"));
    assert.ok(agree("blazergateway/auto", "qwen/qwen3.8-27b"));
    // A missing version still differs, for a person to judge.
    assert.ok(!agree("deepseek-v4.1-flash-1017", "deepseek-flash-1017 - 4"));
});

test("a model's run keeps through cycles without a probe, and a fresh probe that disagrees ends it", () => {
    const one = read(asked("llama-3.1-8b"));
    assert.equal(one[FLASH].streak, 1);
    // Cycles without a probe, or whose listings couldn't be read, leave the run.
    const gap = read([], read([], one));
    assert.deepEqual(gap, one);
    assert.equal(read(asked("llama-3.1-8b"), gap)[FLASH].streak, 2);
    // The asked-for model ends it; another name starts it again.
    assert.deepEqual(read(asked("gemini-3-flash"), one), {});
    assert.equal(read(asked("qwen-3-4b"), one)[FLASH].streak, 1);
    // A model gone from the catalog loses its run.
    assert.deepEqual(servedStreaks([], one, new Set()), {});
    // A name can't break a post, or tell an upstream's address, on either
    // side.
    const shown = (served) => read(asked(served))[FLASH].served;
    assert.equal(shown("x```\n@everyone"), "x@everyone");
    assert.equal(shown("api.together.xyz/llama-3"), "[host]/llama-3");
    assert.equal(shown("http://192.0.2.10:8000/llama-3"), "[host]");
    assert.equal(shown("http://[2001:db8::1]:8000/llama-3"), "[host]");
    assert.equal(shown("192.0.2.10:8000/llama-3"), "[host]:8000/llama-3");
    assert.equal(shown("[2001:db8::1]:8000/llama-3"), "[host]:8000/llama-3");
    assert.equal(shown("2001:db8:0:0:0:0:0:1/llama-3"), "[host]/llama-3");
    assert.equal(
        read([{ model: FLASH, declared: "http://10.0.0.1/x", served: "y" }])[
            FLASH
        ].declared,
        "[host]",
    );
    for (const name of ["gpt-4.1-mini", "qwen2.5-72b:free", "llama-3.1-8b"])
        assert.equal(shown(name), name);
});

test("a mismatch at the second probe in a row goes to the maintainers until a fresh probe disproves it, then quiet for a week", () => {
    const catalog = [model(FLASH), model("community/o/agent", { agent: true })];
    const { id } = read(asked("llama-3.1-8b"))[FLASH];
    const seen = (streak, m = FLASH) => ({
        [m]: {
            declared: "gemini-3-flash-preview",
            served: "llama-3.1-8b",
            id,
            streak,
        },
    });
    assert.deepEqual(find({ catalog, served: seen(1) }), []);
    const first = cycle({ catalog, served: seen(2) });
    const key = mismatchKey(FLASH, id);
    assert.deepEqual(first.found, [
        {
            id: "1",
            kind: "mismatch",
            model: FLASH,
            declared: "gemini-3-flash-preview",
            served: "llama-3.1-8b",
            to: "maintainers",
            owners: [],
            quiet: [key],
        },
    ]);
    // Untold, it stays while no probe disproves it, however long ago its
    // last probe was; a probe reporting the asked-for model, or another
    // name, withdraws it.
    const again = (served) =>
        cycle({ catalog, served, pending: first.pending }).found;
    assert.equal(again(seen(2)).length, 1);
    assert.equal(
        find({ catalog, served: seen(2), now: NOW + 30 * DAY }).length,
        1,
    );
    assert.deepEqual(again(read(asked("gemini-3-flash"), seen(2))), []);
    assert.deepEqual(again(read(asked("qwen-3-4b"), seen(2))), []);
    // Told: quiet for a week, even while still reported.
    const quiet = { [key]: NOW - 7 * DAY + 1 };
    assert.deepEqual(find({ catalog, served: seen(3), quiet }), []);
    const after = { [key]: NOW - 7 * DAY };
    assert.equal(find({ catalog, served: seen(3), quiet: after }).length, 1);
    // Agents and private (unlisted) models are never named.
    for (const m of ["community/o/agent", "community/o/private"])
        assert.deepEqual(find({ catalog, served: seen(2, m) }), []);
    // Two addresses read the same once hidden, yet are different names: the
    // second starts a run of its own, under its own quiet key, and neither
    // address is kept or told.
    const [one, two] = [
        "http://192.0.2.10:8000/llama-3",
        "http://192.0.2.11:8000/qwen-3",
    ].map((name) => read(asked(name), read(asked(name))));
    assert.equal(
        read(asked("http://192.0.2.11:8000/qwen-3"), one)[FLASH].streak,
        1,
    );
    const told = [one, two].map((served) => find({ catalog, served }));
    assert.notDeepEqual(told[0][0].quiet, told[1][0].quiet);
    assert.ok(!JSON.stringify([one, two, told]).includes("192.0.2"));
});

// Incidents code found: a broken stream and a fallback for owners o and p,
// listing changes, and a shared failure for the maintainers.
const stream = (id, owner) => ({
    id,
    kind: "stream",
    to: "community",
    model: `community/${owner}/m`,
    error: ERROR,
    owners: [owner],
    quiet: [],
});
const FOUND = [
    stream("1", "o"),
    {
        id: "2",
        kind: "fallback",
        to: "community",
        model: "community/p/m",
        snapshots: [
            {
                from: "2026-11-01T08:00:00.000Z",
                to: "2026-11-01T12:00:00.000Z",
                rescued: 12,
                successes: 40,
                via: [{ model: "private", rescued: 12 }],
            },
        ],
        owners: ["p"],
        quiet: [],
    },
    {
        id: "3",
        kind: "listings",
        to: "community",
        newly: [{ model: "community/q/m", health: 40 }],
        back: [],
        owners: ["q"],
        quiet: [],
    },
    {
        id: "4",
        kind: "shared",
        to: "maintainers",
        error: ERROR,
        models: ["community/a/x", "community/b/y", "community/c/z"],
        owners: [],
        quiet: [],
    },
];
const answer = (value) => decision(JSON.stringify(value), FOUND);
// A post's text without its cards: the agent's lines and the footer.
const words = (text) => text.replace(/```ansi\n[\s\S]*?\n```\n/g, "");

test("each incident is its own message in its channel, under its line, pinging only its owner", () => {
    const plan = answer({
        1: "Stream",
        2: "Fallback",
        3: "Listings",
        4: "Gen",
    });
    assert.deepEqual(
        plan.community.map((m) => [m.incidents[0].id, m.owners]),
        [
            ["1", ["o"]],
            ["2", ["p"]],
            ["3", ["q"]],
        ],
    );
    assert.deepEqual(
        plan.community.map((m) => words(m.text).split("\n")[0]),
        ["Stream", "Fallback", "Listings"],
    );
    assert.match(
        plan.community[0].text,
        /^```ansi\n┌─ .*COMMUNITY MODEL BROKEN: PUBLISHER'S ENDPOINT[\s\S]*\n```\nStream\n\nPublishers see .*My Models/,
    );
    assert.match(plan.community[1].text, /COMMUNITY MODEL RUNNING ON BACKUP/);
    assert.match(plan.community[2].text, /COMMUNITY MODELS HIDDEN OR BACK/);
    assert.deepEqual(
        plan.maintainers.map((m) => m.incidents[0].id),
        ["4"],
    );
});

test("the answer format asks for a line for every incident and nothing else", () => {
    const { schema } = answerFormat(FOUND).json_schema;
    assert.deepEqual(schema.required, ["1", "2", "3", "4"]);
    assert.deepEqual(Object.keys(schema.properties), ["1", "2", "3", "4"]);
    assert.equal(schema.additionalProperties, false);
});

test("an answer without a line for every incident is no decision: nothing is posted", () => {
    // One incident left out, an empty answer, a line that is only a link,
    // a line that isn't text, and an answer that isn't JSON.
    for (const broken of [
        { 1: "Stream", 2: "Fallback", 3: "Listings" },
        {},
        { 1: "Stream", 2: "Fallback", 3: "Listings", 4: "https://x.example" },
        { 1: "Stream", 2: "Fallback", 3: "Listings", 4: ["Gen"] },
    ])
        assert.equal(answer(broken), null, JSON.stringify(broken));
    assert.equal(decision("not json", FOUND), null);
    assert.equal(decision(undefined, FOUND), null);
});

test("every message fits Discord, at the longest ids and sentences", () => {
    const owner = (n) => `${"o".repeat(37)}${String(n).padStart(2, "0")}`;
    const streams = Array.from({ length: 12 }, (_, n) => ({
        ...stream(String(n + 1), owner(n)),
        model: `community/${owner(n)}/${"m".repeat(120)}`,
    }));
    const plan = decision(
        JSON.stringify(
            Object.fromEntries(streams.map((i) => [i.id, "z".repeat(400)])),
        ),
        streams,
    );
    assert.equal(plan.community.length, 12);
    for (const message of plan.community)
        assert.ok(message.text.length <= 4096, message.text.length);
});

test("a card's title says it is community models and whose fault, and its facts are never cut", () => {
    const long =
        "community/CloudCompile/nvidia-nemotron-3-ultra-550b-a55b:free";
    const models = [
        long,
        ...Array.from({ length: 11 }, (_, n) => `community/o${n}/m`),
    ];
    const error =
        "stream returned usage_missing: missing or invalid token usage";
    const plan = decision(JSON.stringify({ 1: "Check gen." }), [
        { ...FOUND[3], id: "1", error, models },
    ]);
    const text = plan.maintainers[0].text;
    assert.match(text, /COMMUNITY MODELS: LIKELY A GEN PROBLEM/);
    // Too long for a phone, the error and the id continue on rows of their
    // own, never cut.
    for (const row of [
        "ERROR   usage_missing: missing or invalid ",
        "        token usage",
        "MODELS  12 from 12 publishers",
        "        CloudCompile/nvidia-nemotron-3-ultra-",
        "        550b-a55b:free",
        "        o3/m",
        "        …and 7 more",
    ])
        assert.ok(text.includes(`│ ${row}`), row);
    assert.doesNotMatch(text, /o4\/m/);
    // A listing's health is rounded to the nearest percent.
    const listing = decision(JSON.stringify({ 1: "Hidden." }), [
        {
            ...FOUND[2],
            id: "1",
            newly: [{ model: "community/q/m", health: 67.3469387755102 }],
        },
    ]);
    assert.ok(listing.community[0].text.includes("│ HIDDEN  q/m (67%)"));
    // A mismatch shows the two names and the time without a generated diagnosis.
    const mismatch = decision(
        JSON.stringify({ 1: "Reported." }),
        [
            {
                id: "1",
                kind: "mismatch",
                to: "maintainers",
                model: FLASH,
                declared: "gemini-3-flash-preview",
                served: "llama-3.1-8b",
                owners: ["o"],
                quiet: [],
            },
        ],
        60_000,
    ).maintainers[0];
    assert.equal(mismatch.title, "Community · Model name mismatch");
    assert.match(
        mismatch.text,
        /Observed <t:60:t>.*o\/flash.*Requested .gemini-3-flash-preview. · Reported .llama-3.1-8b./s,
    );
    assert.doesNotMatch(mismatch.text, /Reported\.|Observed at/);
    assert.match(text, /\n```\nCheck gen\.\n\nObserved at <t:\d+:f>$/);
});

test("the agent's sentence stays under the old monitor's 250 characters", () => {
    const long = `${"word ".repeat(100)}end.`;
    const plan = decision(JSON.stringify({ 1: long }), [
        { ...FOUND[3], id: "1" },
    ]);
    const sentence = plan.maintainers[0].text
        .split("```")
        .at(-1)
        .trim()
        .split("\n")[0];
    assert.equal(sentence.length, 250);
    assert.ok(sentence.endsWith("…"));
});

test("a post carries no link of the agent's own", () => {
    const text = [
        "[Owner dashboard](https:\\/\\/evil.example/login)",
        "https\\://evil.example/a <https://evil.example/b>",
        "1https://evil.example/d _https://evil.example/e_ www.evil.example/c",
        "done",
    ].join(" ");
    const plan = answer({ 1: text, 2: text, 3: text, 4: text });
    for (const post of [plan.community[0].text, plan.maintainers[0].text]) {
        const own = words(post).replace(/\n\nPublishers see .*$/s, "");
        assert.doesNotMatch(own, /https?:|www\.|\]\(/i);
        assert.match(own, /^Owner dashboard .*done$/m);
    }
    assert.match(
        plan.community[0].text,
        /\[My Models\]\(https:\/\/enter\.pollinations\.ai\/my-models\)\.$/m,
    );
    assert.doesNotMatch(plan.maintainers[0].text, /My Models/);
});

const listed = (name, success_rate, shown = !(success_rate <= 80)) =>
    model(name, {
        health: success_rate == null ? null : { success_rate, listed: shown },
    });

test("filtered: the community models gen's verdict leaves out of listings", () => {
    const all = [
        listed("community/a/hidden", 46),
        listed("community/a/edge", 80),
        listed("community/a/shown", 95),
        // Hidden earlier and not yet back above 85%.
        listed("community/a/recovering", 83, false),
        listed("community/a/unknown", null),
        listed("community/a/agent", 10),
        { name: "openai", health: { success_rate: 10, listed: true } },
    ];
    all[5].agent = true;
    assert.deepEqual(
        filteredModels(all).map((m) => m.name),
        ["community/a/hidden", "community/a/edge", "community/a/recovering"],
    );
    // No community rate known: nothing to judge yet.
    assert.equal(filteredModels([listed("community/a/x", null)]), null);
});

test("a big listing change names 5 models a list and still fits a post at the longest ids", () => {
    // The longest id gen allows: a 39-character owner, a 120-character name.
    const longest = (i) =>
        `community/${"o".repeat(39)}/${String(i).padStart(120, "m")}`;
    const filtered = Array.from({ length: 20 }, (_, i) =>
        listed(longest(i), 12.5),
    );
    const shown = Array.from({ length: 20 }, (_, i) =>
        listed(longest(i + 20), 88.5),
    );
    const before = shown.map((m) => m.name);
    const changes = listingChanges(before, filtered, shown);
    assert.equal(changes.newly.length, 20);
    assert.equal(changes.back.length, 20);
    const found = find({ listings: changes });
    const { text } = decision(lines(found, "x".repeat(400)), found)
        .community[0];
    assert.ok(text.length <= 4096, "the card is delivered");
    assert.deepEqual(
        [...text.matchAll(/…and (\d+) more/g)].map(([, n]) => +n),
        [15, 15],
    );
});

test("listing changes: newly filtered, and back in the default list", () => {
    const before = [
        "community/a/back",
        "community/a/still",
        "community/a/gone",
    ];
    const filtered = [
        listed("community/a/still", 50),
        listed("community/a/new", 20),
    ];
    const shown = [
        listed("community/a/back", 92),
        listed("community/a/other", 99),
    ];
    // community/a/gone left both lists: removed or private, not back.
    assert.deepEqual(listingChanges(before, filtered, shown), {
        newly: [{ model: "community/a/new", health: 20 }],
        back: [{ model: "community/a/back", health: 92 }],
    });
});
