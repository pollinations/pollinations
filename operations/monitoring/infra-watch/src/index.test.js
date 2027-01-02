import {
    applyD1Migrations,
    env,
    evictDurableObject,
    runInDurableObject,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { gpuBackupKey } from "../../../../shared/gpu-registry.ts";
import {
    getModels,
    getRegistryModelDefinition,
} from "../../../../shared/registry/registry.ts";
import { DAILY_LIMIT } from "./investigate.js";
import {
    PURCHASED_SQL,
    releasePage,
    restrictDomain,
    restrictionCandidatesSql,
    restrictionSql,
    trackDomainHolds,
} from "./quest-restrictions.js";
import { CHECKING } from "./rules.js";

const GREEN = 0x639922;
// A closed outage card: it ends with its summary.
const over = (w) => w.text.includes("### ⏱️ Lasted");
const KEY = "model:a/model";
const AUTHORIZE = {
    github: "https://github.com/login/oauth/authorize?client_id=test",
    google: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
};
const MINUTE = 60_000;
const row = (ok, total, model = "a/model") => ({
    model,
    is_rollup: 1,
    total_requests: total,
    status_2xx: ok,
    errors_4xx: 0,
    retried_503s: 0,
    fallback_rescues: 0,
});
const BAD = [row(10, 40)];
// One failed real call for each community model in the catalog, so each is
// in use and due for its probe.
const usedModels = () =>
    (world.catalog ?? [])
        .filter((m) => m.community)
        .map((m) => ({ ...row(0, 1, m.name), errors_5xx: 1 }));
const OK = [row(40, 40)];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The outside world as each test sets it: gen's status rows, how long the AI
// and Tinybird take, and how Discord answers. Every Discord write is
// recorded, and `seen` hears each one Discord accepts.
let world;

async function discord(url, init) {
    if (init.method === "DELETE") {
        const write = { method: "DELETE", path: url.pathname, text: "" };
        write.ok = !world.fails(write);
        world.writes.push(write);
        return new Response(null, { status: write.ok ? 204 : 503 });
    }
    const { content, embeds, allowed_mentions } = JSON.parse(init.body);
    const write = {
        method: init.method,
        path: url.pathname,
        color: embeds[0]?.color,
        title: embeds[0]?.title,
        text: embeds[0]?.description ?? "",
        content,
        users: allowed_mentions.users,
    };
    await sleep(world.delay(write));
    write.ok = !world.fails(write);
    world.writes.push(write);
    if (!write.ok)
        return new Response("unavailable", {
            status: world.failStatus ?? 503,
        });
    world.seen(write);
    if (init.method === "PATCH") return Response.json({});
    world.posts++;
    if (!world.receipt) return new Response("saved");
    return Response.json({ id: `m${world.posts}`, channel_id: "c1" });
}

async function fake(input, init = {}) {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/v0/events") {
        world.appends.push({ url, init });
        return (
            world.append?.() ??
            Response.json({
                successful_rows: init.body.split("\n").length,
                quarantined_rows: 0,
            })
        );
    }
    if (url.hostname === "discord.test") return discord(url, init);
    if (url.pathname === "/") return new Response("ok");
    // The sign-in probe: Enter's start, then the provider's authorize URL.
    if (url.href === "https://enter.pollinations.ai/api/auth/sign-in/social") {
        const { provider } = JSON.parse(init.body);
        world.signInStarts.push(
            `${provider} ${init.headers["X-Infra-Watch-Probe"]}`,
        );
        if (world.startStatus)
            return new Response(null, { status: world.startStatus });
        return Response.json({
            url: world.authorizeUrl?.[provider] ?? AUTHORIZE[provider],
        });
    }
    if (url.href === AUTHORIZE.github) return world.authorize("github");
    if (url.href === AUTHORIZE.google) return world.authorize("google");
    // Enter's key check, made with the probe key.
    if (url.href === "https://enter.pollinations.ai/api/account/key") {
        world.enterKey = init.headers.authorization;
        if (world.enter === "reset") throw new Error("connection reset");
        return new Response(null, { status: world.enter });
    }
    if (url.pathname === "/models/status") {
        if (world.statusDown)
            return new Response("unavailable", { status: 503 });
        const regular = url.searchParams.get("traffic") === "regular";
        if (!regular)
            world.statusWindows.push([
                Number(url.searchParams.get("minutes")),
                url.searchParams.get("window_by"),
            ]);
        return Response.json({
            data: regular ? (world.regular ?? usedModels()) : world.rows,
        });
    }
    // The full catalog, or the default listing without filtered models.
    if (url.pathname === "/models" && world.catalog === null)
        return new Response("unavailable", { status: 503 });
    if (url.pathname === "/models")
        return Response.json(
            url.searchParams.has("reliability")
                ? world.catalog
                : (world.shown ?? world.catalog),
        );
    if (url.pathname.endsWith("/infra_watch_daily_models.json")) {
        world.dailyReads.push(Number(url.searchParams.get("day_start")));
        return world.dailyRows
            ? Response.json({ data: world.dailyRows })
            : new Response("unavailable", { status: 503 });
    }
    if (url.pathname.endsWith("/infra_watch_quest_observations.json")) {
        world.questReads.push(Number(url.searchParams.get("day_start")));
        return world.observations
            ? Response.json({ data: world.observations })
            : new Response("unavailable", { status: 503 });
    }
    if (url.pathname.endsWith("/infra_watch_model_sample.json")) {
        const params = Object.fromEntries(url.searchParams);
        world.sampleReads.push(params);
        if (!world.modelSample)
            return new Response("unavailable", { status: 503 });
        return Response.json({ data: world.modelSample });
    }
    if (url.pathname.endsWith("/infra_watch_legacy.json")) {
        world.legacyReads++;
        return world.legacy
            ? Response.json({ data: world.legacy })
            : new Response("unavailable", { status: 503 });
    }
    if (url.pathname.endsWith("/infra_watch_freshness.json")) {
        const seconds = url.searchParams.get("d1_seconds");
        world.freshnessReads.push(seconds);
        const rows =
            seconds && "recent" in world ? world.recent : world.freshness;
        return rows
            ? Response.json({ data: rows })
            : new Response("unavailable", { status: 503 });
    }
    if (url.pathname.endsWith("/infra_watch_errors.json"))
        return Response.json({ data: [] });
    if (url.pathname.endsWith("/infra_watch_sign_in.json"))
        return world.signIn
            ? Response.json({ data: world.signIn })
            : new Response("unavailable", { status: 503 });
    if (url.pathname.endsWith("/infra_watch_payments.json"))
        return world.payments
            ? Response.json({ data: world.payments })
            : new Response("unavailable", { status: 503 });
    if (url.pathname.endsWith("/infra_watch_d1.json"))
        return world.d1
            ? Response.json({ data: world.d1 })
            : new Response("unavailable", { status: 503 });
    if (url.pathname.endsWith("/infra_watch_early_errors.json"))
        return world.early
            ? Response.json({ data: world.early })
            : new Response("unavailable", { status: 503 });
    if (url.pathname.endsWith("/infra_watch_request_limit.json"))
        return world.refused
            ? Response.json({ data: world.refused })
            : new Response("unavailable", { status: 503 });
    if (
        url.hostname === "api.cloudflare.com" &&
        url.pathname.endsWith("/logs/audit")
    )
        return world.audit(url, init);
    // Cloudflare's Workers invocation analytics.
    if (url.hostname === "api.cloudflare.com") {
        world.memoryQuery = JSON.parse(init.body).query;
        if (!world.memory) return new Response("unavailable", { status: 503 });
        return Response.json({
            data: {
                viewer: {
                    accounts: [
                        {
                            workersInvocationsAdaptive: world.memory,
                            durableObjectsInvocationsAdaptiveGroups:
                                world.objectMemory,
                        },
                    ],
                },
            },
        });
    }
    if (url.pathname.endsWith("/infra_watch_signups.json"))
        return world.signups
            ? Response.json({ data: world.signups })
            : new Response("unavailable", { status: 503 });
    // A probe: streamed chat, or an image.
    if (
        url.pathname.startsWith("/v1/images/") ||
        (url.pathname === "/v1/chat/completions" &&
            JSON.parse(init.body).stream)
    ) {
        const body = JSON.parse(init.body);
        world.probes.push(`${url.pathname} ${body.model}`);
        return world.probe(url.pathname, body);
    }
    if (url.pathname === "/v1/chat/completions") {
        const { messages } = JSON.parse(init.body);
        // The community agent answers with its posts.
        if (
            messages[0].content.startsWith(
                "You write the Pollinations community",
            )
        ) {
            const facts = JSON.parse(messages[1].content);
            world.agentFacts.push(facts);
            world.agentKeys.push(init.headers.authorization);
            const content = JSON.stringify(world.agent(facts));
            return Response.json({ choices: [{ message: { content } }] });
        }
        await world.aiGate;
        await sleep(world.aiDelay);
        world.answers++;
        const content = world.aiReply ?? `Line ${world.answers}.`;
        return Response.json({ choices: [{ message: { content } }] });
    }
    // The weekly eval's index: no run unless a test sets one.
    if (url.hostname === "raw.githubusercontent.com")
        return Response.json(world.evals ?? { runs: [] });
    throw new Error(`unexpected fetch ${url}`);
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

const gpuHeartbeat = (pool, id, at = Date.now(), environment = "production") =>
    env.GEN_KV.put(
        `image:server:${environment}:${pool}:${id}`,
        JSON.stringify({
            url: `https://${id}.test`,
            lastHeartbeat: at,
        }),
    );
const healthyGpuPools = () =>
    Promise.all([
        gpuHeartbeat("flux", "flux"),
        gpuHeartbeat("zimage", "zimage"),
        gpuHeartbeat("sana", "sana1"),
        gpuHeartbeat("sana", "sana2"),
    ]);

beforeEach(async () => {
    world = {
        rows: [],
        // Unset: every community model has real traffic (usedModels).
        regular: null,
        probes: [],
        agentFacts: [],
        agentKeys: [],
        agent: () => ({ community: null, maintainers: null }),
        legacy: [],
        legacyReads: 0,
        payments: [],
        signIn: [
            { provider: "github", started: 45, returned: 40, completed: 38 },
        ],
        signInStarts: [],
        authorize: () =>
            new Response(null, {
                status: 302,
                headers: { location: "https://provider.test/login" },
            }),
        early: [],
        d1: [],
        memory: [],
        objectMemory: [],
        refused: [],
        enter: 200,
        catalog: [{ name: "a/model" }, { name: "b/model" }],
        signups: [],
        freshness: [],
        freshnessReads: [],
        aiGate: null,
        aiDelay: 0,
        modelSample: [sample(25, 2), routeSample(40)],
        statusWindows: [],
        sampleReads: [],
        dailyRows: [],
        dailyReads: [],
        questReads: [],
        observations: [],
        receipt: true,
        fails: () => false,
        delay: () => 0,
        seen: () => {},
        writes: [],
        appends: [],
        posts: 0,
        answers: 0,
    };
    vi.stubGlobal("fetch", fake);
    await healthyGpuPools();
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const watch = () => env.WATCH.get(env.WATCH.idFromName(crypto.randomUUID()));
const checks = async (stub, n) => {
    for (let i = 0; i < n; i++) await stub.check();
};
// Waits for the AI lines and card edits still running in the background.
const settle = (stub) =>
    runInDurableObject(stub, async (instance) => {
        await instance.background(async () => {});
        await instance.writes(async () => {});
    });
const stored = (stub, key) =>
    runInDurableObject(stub, (_, state) => state.storage.get(key));
// The edits Discord accepted for one card, in order.
const edits = (id) =>
    world.writes.filter(
        (w) => w.ok && w.method === "PATCH" && w.path.endsWith(`/${id}`),
    );

// Tinybird reports final request counts and route-attempt counts separately.
const sample = (failed, accounts, affected = accounts) => ({
    is_rollup: 1,
    attempts: 100,
    failures: failed,
    callers: 8,
    failing_callers: accounts,
    overall_affected: affected,
});
const routeSample = (failed) => ({
    is_rollup: 0,
    id: "a/model",
    provider: "azure",
    fallback: 0,
    attempts: 100,
    failures: failed,
});

it("shows excluded responses separately, retaining the number of the attempted fallback", async () => {
    const model = getModels().find(
        (id) => getRegistryModelDefinition(id).fallbacks?.length >= 2,
    );
    const [first, second] = getRegistryModelDefinition(model).fallbacks;
    world.catalog = [{ name: model }];
    world.rows = [row(10, 40, model)];
    world.modelSample = [
        sample(20, 2),
        {
            ...routeSample(20),
            id: model,
            provider: getRegistryModelDefinition(model).provider,
        },
        {
            id: second,
            provider: getRegistryModelDefinition(second).provider,
            fallback: 1,
            is_rollup: 0,
            attempts: 0,
            failures: 0,
            excluded: 7,
        },
    ];

    const stub = watch();
    await stub.check();
    const [card] = posted();
    expect(card.title).toBe(model);
    expect(card.text).toContain(
        `Primary · \`${getRegistryModelDefinition(model).provider}\``,
    );
    expect(card.text).not.toContain("Fallback 1");
    expect(card.text).toMatch(/Fallback 2 .*7 excluded \(4xx\)/);
    const { timeline } = (await stored(stub, "state")).open[`model:${model}`];
    expect(timeline[0].routes.slice(1, 3)).toMatchObject([
        { id: first, attempts: 0, excluded: 0 },
        { id: second, attempts: 0, excluded: 7 },
    ]);
});

describe("Quest backup budget", () => {
    afterEach(async () => {
        await env.DB.exec("DELETE FROM quest_backup_spend");
    });

    const setBackupSpend = (amount) =>
        env.DB.prepare(
            "INSERT OR REPLACE INTO quest_backup_spend (day, amount) VALUES (date('now'), ?)",
        )
            .bind(amount)
            .run();

    it("alerts once at each Quest backup threshold, even if reservations shrink", async () => {
        const stub = watch();
        await enableLogging(stub);
        world.rows = [
            { ...row(17, 18), is_rollup: 0, provider: "aws", fallback_used: 1 },
            {
                ...row(70, 70, "other/model"),
                is_rollup: 0,
                provider: "private",
                fallback_used: 1,
            },
        ];
        for (const amount of [12.49, 12.5, 18.749, 18.75, 12.5, 24.75]) {
            await setBackupSpend(amount);
            await stub.check();
        }
        // Exactly $0.25 left still admits a minimum hold.
        expect(posted()).toHaveLength(2);
        await setBackupSpend(24.75000001);
        await stub.check();
        expect(posted()).toHaveLength(3);
        for (const amount of [24.75, 24.8, 25, 26]) {
            await setBackupSpend(amount);
            await stub.check();
        }
        const cards = posted();
        expect(cards.map((c) => c.title)).toEqual([
            "🟡 Quest backup budget · 50%",
            "🟠 Quest backup budget · 75%",
            "🔴 Quest backup budget exhausted",
        ]);
        expect(cards.map((c) => c.color)).toEqual([
            0xef9f27, 0xd85a30, 0xe24b4a,
        ]);
        expect(cards[0].text).toContain("$12.50 of $25.00 spent or reserved");
        expect(cards[0].text).toContain("a/model → aws");
        expect(cards[0].text).not.toContain("other/model");
        expect(cards[1].text).toContain("$18.75");
        expect(cards[2].text).toContain("$0.25 minimum");
        expect(cards[2].text).toContain("paid credit");
        expect(
            world.appends.map((a) => JSON.parse(a.init.body).severity),
        ).toEqual(["warning", "degraded", "critical"]);
    });

    it("retries the highest Quest alert after Discord fails and resets on the next UTC day", async () => {
        const stub = watch();
        await stub.check();
        expect(posted()).toHaveLength(0);
        await setBackupSpend(25.1);
        world.failStatus = 400;
        world.fails = () => true;
        await stub.check();
        expect(posted()).toHaveLength(0);
        world.fails = () => false;
        await checks(stub, 2);
        expect(posted()).toHaveLength(1);
        expect(posted()[0].title).toContain("budget exhausted");
        await runInDurableObject(stub, (_, state) =>
            state.storage.put("questBackup", {
                day: "2000-01-01",
                percent: 100,
            }),
        );
        await setBackupSpend(12.5);
        await stub.check();
        expect(posted().map((c) => c.title)).toEqual([
            "🔴 Quest backup budget exhausted",
            "🟡 Quest backup budget · 50%",
        ]);
    });
});

it("reads a fixed UTC day and preserves the daily card across delivery retries", async () => {
    const stub = watch();
    const route = (provider, ok, total, fallback_used) => ({
        ...row(ok, total),
        is_rollup: 0,
        provider,
        fallback_used,
    });
    world.rows = [
        { ...row(64, 64), fallback_rescues: 38 },
        route("openrouter", 26, 102, false),
        route("deepinfra", 38, 38, true),
    ];
    const totals = {
        model: "a/model",
        final_requests: 84,
        final_2xx: 64,
        final_5xx: 0,
        before_4xx: 20,
        accounts_before_4xx: 1,
        fallback_rescues: 38,
    };
    // A new Watch only starts its day.
    await checks(stub, 3);
    expect(posted()).toHaveLength(0);
    // The day turns at 01:00 UTC.
    const today = new Date(Date.now() - 3_600_000).toISOString().slice(0, 10);
    expect(await stored(stub, "daily")).toEqual({ day: today });
    // The first check of the next UTC day posts the day before.
    await runInDurableObject(stub, (_, state) =>
        state.storage.put("daily", { day: "2026-12-10" }),
    );
    const dayStart = Date.UTC(2026, 11, 10) / 1000;
    world.dailyRows = null;
    await stub.check();
    expect(await stored(stub, "daily")).toEqual({ day: "2026-12-10" });
    world.dailyRows = [totals];
    // Discord refuses it first: the card waits, with the numbers it read.
    world.fails = () => true;
    await stub.check();
    expect((await stored(stub, "daily")).card).toBeTruthy();
    world.rows = [row(64, 64)];
    world.dailyRows = [];
    world.fails = () => false;
    await stub.check();
    const [daily] = posted();
    expect(posted()).toHaveLength(1);
    expect(daily.text).toContain("DAILY · 10 Dec");
    expect(daily.text).toContain("FALLBACK SAVED IT");
    expect(daily.text).toMatch(/a\/model +38 +59\.38%/);
    expect(daily.text).toContain("FINAL 4XX BEFORE CALL");
    expect(daily.text).toMatch(/a\/model +20 +1/);
    expect(daily.text).not.toContain("FINAL 5XX");
    expect(world.dailyReads).toEqual([dayStart, dayStart]);
    expect(await stored(stub, "daily")).toEqual({ day: today });
    // A card Discord still refused at the next midnight goes out first.
    world.dailyRows = [totals];
    await runInDurableObject(stub, (_, state) =>
        state.storage.put("daily", {
            day: "2026-12-11",
            card: { text: "waiting card", color: 0 },
        }),
    );
    await stub.check();
    expect(
        posted()
            .slice(1)
            .map((p) => p.text.slice(0, 30)),
    ).toEqual(["waiting card", expect.stringContaining("```ansi")]);
    expect(posted()[2].text).toContain("DAILY · 11 Dec");
    expect(await stored(stub, "daily")).toEqual({ day: today });
});

it("reports Quest observations for 14 full days without triggering a hold", async () => {
    const stub = watch();
    const start = Date.UTC(2027, 0, 3);
    const day = 86400000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start - 3600000);
    await healthyGpuPools();
    await stub.check();
    const observations = [
        {
            domain: "burst.test",
            accounts: 5,
            burst: 5,
            shared: 0,
            fast_keys: 4,
            held: 1,
            known: 4,
        },
        {
            domain: "shared.test",
            accounts: 2,
            burst: 0,
            shared: 2,
            fast_keys: 0,
            held: 0,
            known: 2,
        },
    ];
    for (let n = 0; n <= 15; n++) {
        clock.mockReturnValue(start + n * day + 3600000);
        await healthyGpuPools();
        if (n === 2) await evictDurableObject(stub);
        world.observations = observations;
        if (n === 13) world.observations = [];
        if (n === 14) {
            world.observations = null;
            world.dailyRows = [
                {
                    model: "a/model",
                    final_5xx: 100,
                    final_2xx: 0,
                    accounts_5xx: 2,
                },
            ];
        }
        await stub.check();
    }
    expect(world.questReads).toEqual(
        Array.from({ length: 14 }, (_, n) => (start + n * day) / 1000),
    );
    const reports = posted().filter((w) => w.text.includes("OBSERVATION ONLY"));
    expect(reports).toHaveLength(14);
    expect(reports[0].text).toMatch(/burst.test +5 +0 +4 +1\/4/);
    expect(reports[0].text).toMatch(/shared.test +0 +2 +0 +0\/2/);
    expect(reports[0].users).toEqual([]);
    expect(reports[12].text).toContain("No matches");
    expect(reports[13].text).toContain("DAY 14/14");
    expect(reports[13].text).toContain("Data unavailable");
    expect(reports[13].text).toContain("FINAL 5XX");
    for (const { domain } of observations)
        expect(await env.SETUP_HOLDS.get(`hold:${domain}`)).toBeNull();
    expect(await stored(stub, "quest-sweeps")).toBeUndefined();
});

it("waits until 01:00 UTC for the previous day's late attempts", async () => {
    const stub = watch();
    const time = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.UTC(2026, 11, 11, 0, 59));
    await healthyGpuPools();
    await runInDurableObject(stub, (_, state) =>
        state.storage.put("daily", { day: "2026-12-10" }),
    );
    await stub.check();
    expect(world.dailyReads).toEqual([]);
    time.mockReturnValue(Date.UTC(2026, 11, 11, 1));
    await stub.check();
    expect(world.dailyReads).toEqual([Date.UTC(2026, 11, 10) / 1000]);
    expect(await stored(stub, "daily")).toEqual({ day: "2026-12-11" });
    // A day already stored before the shift is not built early or twice.
    time.mockReturnValue(Date.UTC(2026, 11, 12, 0, 30));
    await runInDurableObject(stub, (_, state) =>
        state.storage.put("daily", { day: "2026-12-12" }),
    );
    await stub.check();
    time.mockReturnValue(Date.UTC(2026, 11, 12, 1));
    await stub.check();
    expect(world.dailyReads).toEqual([Date.UTC(2026, 11, 10) / 1000]);
});

// Keep simulated incidents within one UTC day so the daily digest is a separate test.
async function incidentClock() {
    const start = Date.UTC(2026, 11, 15, 10);
    const time = vi.spyOn(Date, "now").mockReturnValue(start);
    await healthyGpuPools();
    return { start, time };
}

it("uses completion time for the alert and its traffic baseline", async () => {
    await watch().check();
    expect(world.statusWindows.sort()).toEqual([
        [10, "end"],
        [15, "end"],
        [60, "end"],
    ]);
});

it("appends five-minute model measurements to the original Discord card through recovery", async () => {
    const stub = watch();
    await enableLogging(stub);
    const { start, time } = await incidentClock();
    world.rows = BAD;
    world.modelSample = [sample(25, 1), routeSample(40)];
    await stub.check();
    const [opening] = posted();
    expect(opening.users).toEqual([]);
    expect(opening.text).toContain("25% failed** (25/100)");
    expect(opening.text).toContain("1 account affected");
    expect(JSON.parse(world.appends[0].init.body).key).toBe("a/model");

    world.modelSample = [sample(60, 4), routeSample(75)];
    for (let minute = 1; minute <= 5; minute++) {
        time.mockReturnValue(start + minute * MINUTE);
        await healthyGpuPools();
        await stub.check();
    }
    expect(world.sampleReads).toHaveLength(2);
    expect(world.sampleReads[1].window_from).toBe(
        world.sampleReads[0].window_until,
    );
    expect(
        Number(world.sampleReads[1].window_until) -
            Number(world.sampleReads[1].window_from),
    ).toBe(300);
    const worse = edits("m1").at(-1).text;
    expect(worse).toContain("Worsening");
    expect(worse).toContain("60% failed** (60/100)");
    expect(worse).toContain("4 accounts affected");

    world.modelSample = [sample(0, 0, 4), routeSample(3)];
    time.mockReturnValue(start + 10 * MINUTE);
    await healthyGpuPools();
    await stub.check();
    const rescued = edits("m1").at(-1).text;
    expect(rescued).toMatch(
        /<t:\d+:t> · \*\*0% failed\*\* \(0\/100\) · No customer errors/,
    );
    expect(rescued).toMatch(/^　Primary · `azure` · 3\/100 failed$/m);

    // Only excluded requests arrive. Keep the measurements and the original
    // card even though the 15-minute trigger still sees pre-recovery failures.
    const history = (await stored(stub, "state")).open[KEY].timeline;
    const editCount = edits("m1").length;
    world.modelSample = [
        { ...sample(0, 0, 4), attempts: 0, callers: 0 },
        { ...routeSample(0), attempts: 0, excluded: 3 },
    ];
    for (const minute of [15, 20]) {
        time.mockReturnValue(start + minute * MINUTE);
        await healthyGpuPools();
        await stub.check();
    }
    expect((await stored(stub, "state")).open[KEY].timeline).toEqual(history);
    expect(edits("m1")).toHaveLength(editCount);

    // Five requests, no final or provider errors: the first clean window closes.
    world.modelSample = [
        { ...sample(0, 0, 4), attempts: 5, callers: 1 },
        { ...routeSample(0), attempts: 5 },
    ];
    time.mockReturnValue(start + 25 * MINUTE);
    await healthyGpuPools();
    await stub.check();
    const card = edits("m1");
    expect((await stored(stub, "state")).open[KEY]).toBeUndefined();
    expect(card.at(-1).color).toBe(GREEN);
    expect(card.at(-1).text).toContain("Recovered");
    expect(card.at(-1).text).toContain("0% failed** (0/5)");
    expect(card.at(-1).text).not.toContain("0 accounts affected");
    expect(card.at(-1).text).toContain("4 accounts affected");
    expect(posted()).toHaveLength(1);
    expect(world.answers).toBe(0);
    // The stale 15-minute alarm cannot reopen the card. An actual new outage can.
    time.mockReturnValue(start + 26 * MINUTE);
    await stub.check();
    expect(posted()).toHaveLength(1);
    world.modelSample = [sample(6, 2), routeSample(6)];
    time.mockReturnValue(start + 27 * MINUTE);
    await stub.check();
    expect(posted()).toHaveLength(1);
    world.modelSample = [sample(30, 2), routeSample(30)];
    time.mockReturnValue(start + 28 * MINUTE);
    await stub.check();
    expect(posted()).toHaveLength(2);
    expect(world.sampleReads.at(-1).incident_from).toBe(
        String((start + 25 * MINUTE) / 1000),
    );
});

it.each([
    [[], "Model removed"],
    [["a/model"], "Replaced by b/model"],
])(
    "retires the old card without reporting recovery: %s",
    async (aliases, label) => {
        const stub = watch();
        const { start, time } = await incidentClock();
        await enableLogging(stub);
        world.rows = BAD;
        await stub.check();
        await settle(stub);
        world.catalog = [
            ...getModels().map((name) => ({ name })),
            { name: "b/model", aliases },
        ];
        // No new traffic can establish recovery under the old name.
        world.modelSample = [];
        time.mockReturnValue(start + 5 * MINUTE);
        world.fails = (w) => w.text.includes(label);
        await stub.check();
        const state = await stored(stub, "state");
        expect(state.open[KEY]).toBeUndefined();
        expect(state.recoveredModels[KEY]).toBeUndefined();

        world.fails = () => false;
        await stub.check();
        await settle(stub);
        const card = edits("m1").at(-1);
        expect(card.text).toContain(label);
        expect(card.text).not.toContain("Recovered");
        expect(card.text).toContain("25% failed");
        expect(card.color).not.toBe(GREEN);
        expect(world.sampleReads).toHaveLength(1);
        expect(
            world.appends.map(({ init }) => JSON.parse(init.body).event),
        ).toEqual(["opened", "retired"]);

        world.rows = [row(10, 40, "b/model")];
        world.modelSample = [sample(25, 2), routeSample(40)];
        await stub.check();
        expect(
            (await stored(stub, "state")).open["model:b/model"].messageId,
        ).toBe("m2");
    },
);

it("keeps an open model on failed, empty or partial catalog reads", async () => {
    const stub = watch();
    await incidentClock();
    world.rows = BAD;
    await stub.check();
    for (const catalog of [null, [], [{ name: "b/model" }]]) {
        world.catalog = catalog;
        await stub.check();
        expect((await stored(stub, "state")).open[KEY].messageId).toBe("m1");
    }
    // An ID still listed as canonical takes precedence over an alias.
    world.catalog = [
        ...getModels().map((name) => ({ name })),
        { name: "a/model" },
        { name: "b/model", aliases: ["a/model"] },
    ];
    await stub.check();
    expect((await stored(stub, "state")).open[KEY].messageId).toBe("m1");
});

it("keeps the affected count through idle windows and recounts hourly and on recovery", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    world.rows = BAD;
    world.modelSample = [sample(25, 2), routeSample(40)];
    await stub.check();
    const { incident_from } = world.sampleReads[0];

    const idle = (affected) => [
        { ...sample(0, 0, affected), attempts: 0, callers: 0 },
    ];
    const check = async (minute, rows) => {
        time.mockReturnValue(start + minute * MINUTE);
        world.modelSample = rows;
        await healthyGpuPools();
        await stub.check();
        return (await stored(stub, "state")).open[KEY];
    };
    await check(60, idle(2));
    const reads = world.sampleReads.length;
    const open = await check(65, idle(0));
    expect(world.sampleReads).toHaveLength(reads + 1);
    const probe = world.sampleReads.at(-1);
    expect(probe.incident_from).toBe(probe.window_from);
    expect(open.affectedAccounts).toBe(2);
    expect(open.timeline).toHaveLength(1);

    // A late failure can change the total even while the model is idle.
    expect((await check(120, idle(3))).affectedAccounts).toBe(3);
    expect(world.sampleReads.at(-1).incident_from).toBe(incident_from);

    await check(125, [sample(0, 0, 4), routeSample(2)]);
    expect(world.sampleReads.at(-1).incident_from).toBe(incident_from);
    expect(edits("m1").at(-1).text).toContain("4 accounts affected");
    expect(await check(130, [sample(0, 0, 4), routeSample(0)])).toBeUndefined();
    expect(world.sampleReads.at(-1).incident_from).toBe(incident_from);
    expect(edits("m1").at(-1).color).toBe(GREEN);
    expect(posted()).toHaveLength(1);
});

it("skips an opening alarm when its first complete window already recovered", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    world.rows = BAD;
    world.modelSample = [sample(0, 0, 3), routeSample(0)];
    await stub.check();
    time.mockReturnValue(start + MINUTE);
    await stub.check();
    expect(posted()).toHaveLength(0);
    expect((await stored(stub, "state")).open[KEY]).toBeUndefined();
});

it("closes an existing card at its last clean window when only idle entries followed", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    world.rows = BAD;
    await stub.check();
    await runInDurableObject(stub, async (_, state) => {
        const saved = await state.storage.get("state");
        const incident = saved.open[KEY];
        delete incident.nextSampleAt;
        const clean = {
            from: start,
            at: start + 5 * MINUTE,
            requests: 5,
            failures: 0,
            callers: 1,
            failing_callers: 0,
            state: "No customers hit",
            routes: [{ provider: "azure", attempts: 5, failures: 0 }],
        };
        incident.timeline.push(clean, {
            ...clean,
            from: clean.at,
            at: start + 10 * MINUTE,
            requests: 0,
            callers: 0,
            state: "No eligible requests",
            routes: [],
        });
        await state.storage.put("state", saved);
    });
    await evictDurableObject(stub);
    time.mockReturnValue(start + 11 * MINUTE);
    await healthyGpuPools();
    await stub.check();
    const card = edits("m1").at(-1);
    expect(card.text).toContain("Recovered");
    expect(card.text).toContain("Recovered in 5 min");
    expect(card.text).not.toContain("No eligible requests");
    expect((await stored(stub, "state")).open[KEY]).toBeUndefined();
});

it("retries an unavailable measurement at the same bounds after a restart", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    world.rows = BAD;
    world.modelSample = null;
    await stub.check();
    expect(posted()[0].text).toContain("unavailable");
    const firstRead = world.sampleReads[0];

    await evictDurableObject(stub);
    time.mockReturnValue(start + MINUTE);
    world.modelSample = [sample(25, 2), routeSample(40)];
    await stub.check();
    expect(world.sampleReads[1]).toEqual(firstRead);
    const updated = edits("m1").at(-1).text;
    expect(updated).toContain("25% failed** (25/100)");
    expect(updated).not.toContain("unavailable");
    expect(posted()).toHaveLength(1);
});

const burst = (failures) => [
    { minute: "2026-11-30 10:12:00", failures, ok: 1000 },
];

it("counts a quiet investigation without logging an error or adding a note", async () => {
    const stub = watch();
    const errors = vi.spyOn(console, "error");
    world.aiReply = "";
    world.early = burst(30);
    await stub.check();
    await settle(stub);

    expect(world.answers).toBe(1);
    expect((await stored(stub, "ai")).count).toBe(1);
    expect(await stored(stub, "lines:m1")).toMatchObject({
        pending: false,
        lines: [],
    });
    expect(errors).not.toHaveBeenCalled();
});

it("never edits a closed card back to open", async () => {
    const stub = watch();
    world.enter = 500;
    await checks(stub, 2);
    world.aiDelay = 50;
    // The opening line's edit is slow: still on its way when the card closes.
    let slowed = false;
    world.delay = (w) => {
        if (slowed || !w.text.includes("Line 1.")) return 0;
        slowed = true;
        return 500;
    };
    await stub.check();
    await sleep(150);
    world.enter = 200;
    await stub.check();
    await settle(stub);

    const card = edits("m1");
    const closed = card.findIndex(over);
    expect(closed).toBeGreaterThan(-1);
    expect(card.slice(closed).every(over)).toBe(true);
    expect(card.at(-1).text).toContain("Line 1.");
});

it("keeps a card closed when a late line lands while another closes", async () => {
    const stub = watch();
    world.enter = 500;
    await checks(stub, 2);
    world.payments = [
        {
            kind: "not_credited",
            at: "2026-11-30 10:12:00",
            reason: "pack missing",
        },
    ];
    // The opening lines stay on their way until the first card closes.
    let release;
    world.aiGate = new Promise((resolve) => {
        release = resolve;
    });
    world.seen = (w) => w.path.endsWith("/m1") && over(w) && release();
    await stub.check();
    // No budget left for closing lines, so each close is the card's last
    // edit. Hold the second Discord edit so the late line can race it.
    await runInDurableObject(stub, (_, state) =>
        state.storage.put("ai", {
            day: new Date().toISOString().slice(0, 10),
            count: DAILY_LIMIT,
        }),
    );
    world.delay = (w) => (w.path.endsWith("/m2") && over(w) ? 100 : 0);
    world.enter = 200;
    world.payments = [];
    await stub.check();
    await settle(stub);
    await checks(stub, 2);

    for (const id of ["m1", "m2"]) {
        const card = edits(id);
        const closed = card.findIndex(over);
        expect(closed).toBeGreaterThan(-1);
        expect(card.slice(closed).every(over)).toBe(true);
    }
});

it("opens a new card when a close was edited but never saved", async () => {
    const { time } = await incidentClock();
    const stub = watch();
    world.rows = BAD;
    await stub.check();
    await settle(stub);
    world.rows = OK;
    const start = (await stored(stub, "state")).open[KEY].openedAt;
    time.mockReturnValue(start + 5 * MINUTE);
    world.modelSample = [sample(0, 0, 2), routeSample(0)];
    // The closing check turns the card green, then fails to save its state.
    await runInDurableObject(stub, (_, state) => {
        const put = state.storage.put.bind(state.storage);
        state.storage.put = async (key, value) => {
            if (key === "state") throw new Error("storage unavailable");
            return put(key, value);
        };
    });
    const failure = await stub.check().catch((error) => error);
    expect(failure.message).toContain("storage unavailable");
    expect(edits("m1").at(-1).text).toContain("Recovered");

    await evictDurableObject(stub);
    world.rows = BAD;
    time.mockReturnValue(start + 6 * MINUTE);
    world.modelSample = [sample(25, 2), routeSample(40)];
    await stub.check();
    await settle(stub);
    const card = edits("m1");
    const closed = card.findIndex((w) => w.text.includes("Recovered"));
    expect(closed).toBeGreaterThanOrEqual(0);
    expect(card.slice(closed).every((w) => w.text.includes("Recovered"))).toBe(
        true,
    );
    // The new failure gets its own card.
    expect((await stored(stub, "state")).open[KEY].messageId).toBe("m2");
    const posts = world.writes.filter((w) => w.ok && w.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1].text).toContain("Detected");
});

const posted = () => world.writes.filter((w) => w.ok && w.method === "POST");

it("keeps a worsening error burst on the same message", async () => {
    const stub = watch();
    world.early = burst(30);
    await stub.check();
    await settle(stub);
    world.early = burst(300);
    await stub.check();
    await settle(stub);
    expect(posted()).toHaveLength(1);
    expect(edits("m1").at(-1).text).toContain(
        "300 failures in the worst minute",
    );
    expect((await stored(stub, "state")).open.early.messageId).toBe("m1");
});

it("drops a line lost in a restart instead of checking forever", async () => {
    const stub = watch();
    world.enter = 500;
    await checks(stub, 2);
    await stub.check();
    await settle(stub);
    // A restart while a line was on its way: the saved flag survives, the
    // task doesn't. The stale text forces the next check to edit the card.
    await runInDurableObject(stub, async (_, state) => {
        const saved = await state.storage.get("state");
        saved.open.enter.text = "stale";
        await state.storage.put("state", saved);
        await state.storage.put("lines:m1", {
            lines: [],
            pending: true,
            pendingAt: Date.now() - 11 * 60_000,
        });
    });
    await evictDurableObject(stub);
    await stub.check();
    await settle(stub);

    expect(edits("m1").at(-1).text).not.toContain(CHECKING);
});

it("opens a card only with a readable receipt", async () => {
    const stub = watch();
    world.rows = BAD;
    world.receipt = false;
    const first = await stub.check();
    await settle(stub);
    expect(first.failed).toBe(1);
    expect((await stored(stub, "state")).open[KEY]).toBeUndefined();

    world.receipt = true;
    await stub.check();
    await settle(stub);
    expect((await stored(stub, "state")).open[KEY].messageId).toBe("m2");
    expect(world.writes.some((w) => w.path.endsWith("/undefined"))).toBe(false);
});

// Discord refuses the recovery edit until the next check retries it.
async function closeWithFailedEdit(stub) {
    const { time } = await incidentClock();
    world.rows = BAD;
    await stub.check();
    await settle(stub);
    world.rows = OK;
    world.fails = (w) => w.text.includes("Recovered");
    const incident = (await stored(stub, "state")).open[KEY];
    time.mockReturnValue(incident.openedAt + 5 * MINUTE);
    world.modelSample = [sample(0, 0, 2), routeSample(0)];
    await stub.check();
    await settle(stub);
}

it("retries a closed card's last edit until Discord takes it", async () => {
    const stub = watch();
    await closeWithFailedEdit(stub);
    expect(
        world.writes.some((w) => !w.ok && w.text.includes("Recovered")),
    ).toBe(true);

    world.fails = () => false;
    await stub.check();
    await settle(stub);
    const last = edits("m1").at(-1);
    expect(last.color).toBe(GREEN);
    expect(last.text).toContain("Recovered");
    expect(last.text).toContain("2 accounts affected");
    expect(last.text).not.toContain(CHECKING);
    expect(last.text).toMatch(/🟢 .*0% failed.*Recovered in 5 min$/);

    // Delivered: later checks leave the card alone and forget it.
    const count = edits("m1").length;
    await checks(stub, 2);
    expect(edits("m1").length).toBe(count);
    expect(await stored(stub, "lines:m1")).toBeUndefined();
});

it("gives up on a closed card's last edit after a day", async () => {
    const stub = watch();
    await closeWithFailedEdit(stub);
    await runInDurableObject(stub, async (_, state) => {
        const record = await state.storage.get("lines:m1");
        record.closed.incident.closedAt -= 25 * 60 * 60_000;
        await state.storage.put("lines:m1", record);
    });
    const tries = world.writes.length;
    await stub.check();
    expect(world.writes.length).toBe(tries);
    expect(await stored(stub, "lines:m1")).toBeUndefined();
});

const SINCE = 1_793_404_800;
const BURST = [{ domain: "farm.com", accounts: 31, since: SINCE }];

it("restricts domain accounts once, preserves approvals and purchases, and leaves balances intact", async () => {
    const plan = await env.DB.prepare(
        `EXPLAIN QUERY PLAN SELECT id, ${PURCHASED_SQL} FROM user`,
    ).all();
    // Each correlated purchase lookup must seek this user, not all paid invoices.
    expect(
        plan.results.filter(({ detail }) => detail.includes("user_id=?")),
    ).toHaveLength(3);
    // The sweep reads accounts made since the burst, never the whole table.
    const sweep = await env.DB.prepare(
        `EXPLAIN QUERY PLAN ${restrictionCandidatesSql("cohort.test", SINCE)}`,
    ).all();
    expect(sweep.results.map(({ detail }) => detail).join()).toContain(
        "USING INDEX idx_user_created_at (created_at>?)",
    );
    const accounts = [
        ["farm", "a@cohort.test", null],
        ["subdomain", "a@SUB.COHORT.TEST", null],
        ["unrelated", "a@notcohort.test", null],
        ["cleared", "cleared@cohort.test", 0],
        ["approved", "approved@cohort.test", null],
        ["checkout", "checkout@cohort.test", null],
        ["auto", "auto@cohort.test", null],
        ["failed-auto", "failed-auto@cohort.test", null],
        ["polar", "polar@cohort.test", null],
        ["at-start", "at-start@cohort.test", null, SINCE],
        ["before-start", "before-start@cohort.test", null, SINCE - 1],
    ];
    await env.DB.batch(
        accounts.map(([id, email, restricted, createdAt = SINCE + 60]) =>
            env.DB.prepare(
                "INSERT INTO user (id, name, email, created_at, updated_at, tier_balance, pack_balance, quest_pollen_restricted) VALUES (?, ?, ?, ?, 1, 5, 3, ?)",
            ).bind(id, id, email, createdAt, restricted),
        ),
    );
    await env.DB.batch([
        env.DB.prepare(
            "INSERT INTO stripe_checkout_credits (session_id, event_id, event_type, user_id, pollen_credited, created_at) VALUES ('checkout', 'checkout', 'checkout.session.completed', 'checkout', 5, 1)",
        ),
        env.DB.prepare(
            "INSERT INTO stripe_auto_top_up_attempt (id, user_id, amount_usd, status, created_at, updated_at) VALUES ('auto', 'auto', 5, 'paid', 1, 1), ('failed-auto', 'failed-auto', 5, 'failed', 1, 1)",
        ),
        env.DB.prepare(
            "INSERT INTO polar_checkout_credits (order_id, event_id, event_type, user_id, pollen_credited, polar_created_at, created_at) VALUES ('polar', 'polar', 'order.paid', 'polar', 5, 1, 1)",
        ),
    ]);
    await env.SETUP_HOLDS.put("decision:approved", "approved");
    await restrictDomain(env.DB, env.SETUP_HOLDS, "cohort.test", SINCE);
    const { results } = await env.DB.prepare(
        "SELECT id, quest_pollen_restricted, tier_balance, pack_balance FROM user",
    ).all();
    expect(
        Object.fromEntries(
            results.map((r) => [r.id, r.quest_pollen_restricted]),
        ),
    ).toEqual({
        farm: 1,
        subdomain: 1,
        unrelated: null,
        cleared: 0,
        approved: 0,
        checkout: 0,
        auto: 0,
        "failed-auto": 1,
        polar: 0,
        "at-start": 1,
        "before-start": null,
    });
    expect(
        results.every((r) => r.tier_balance === 5 && r.pack_balance === 3),
    ).toBe(true);

    // A clear is permanent even while the domain keeps producing signups.
    await env.DB.prepare(
        "UPDATE user SET quest_pollen_restricted = 0 WHERE id = 'farm'",
    ).run();
    await env.DB.prepare(
        `INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('late', 'late', 'late@cohort.test', ${SINCE + 120}, 1)`,
    ).run();
    await restrictDomain(env.DB, env.SETUP_HOLDS, "cohort.test", SINCE);
    expect(
        await env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'farm'",
        ).first("quest_pollen_restricted"),
    ).toBe(0);
    expect(
        await env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'late'",
        ).first("quest_pollen_restricted"),
    ).toBe(1);

    // A maintainer's release clears existing accounts explicitly. KV only
    // controls detection, so later scans cannot undo an account-level decision.
    await env.SETUP_HOLDS.put("release:cohort.test", "released");
    expect(
        await releasePage(env.DB, "cohort.test", {
            since: SINCE,
            rowid: 0,
            until: SINCE + 120,
        }),
    ).toBeNull();
    expect(
        await env.DB.prepare(
            "SELECT count(*) AS n FROM user WHERE quest_pollen_restricted = 1",
        ).first("n"),
    ).toBe(0);
    expect(
        await env.DB.prepare(
            "SELECT count(*) AS n FROM user WHERE quest_pollen_restricted IS NULL AND id IN ('before-start','unrelated')",
        ).first("n"),
    ).toBe(2);
    expect(() =>
        restrictionCandidatesSql("cohort.test'; DROP TABLE user", SINCE),
    ).toThrow("Invalid signup domain");
    expect(() => restrictionCandidatesSql("cohort.test", "0 OR 1")).toThrow(
        "burst start",
    );
    expect(() => restrictionSql([])).toThrow("1–200 user IDs");
    expect(() => restrictionSql(Array(201).fill("farm"))).toThrow(
        "1–200 user IDs",
    );
});

it("sweeps each new domain sequentially in bounded batches, then once after KV propagation", async () => {
    const stub = watch();
    world.rows = OK;
    world.signups = ["sweep-a.test", "sweep-b.test"].map((domain) => ({
        domain,
        accounts: 201,
        since: SINCE,
    }));
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<201)
        INSERT INTO user (id, name, email, created_at, updated_at)
        SELECT 'sweep-'||x, 'sweep', x||'@sweep-a.test', ${SINCE}, 1 FROM n`).run();
    await env.DB.prepare(
        `INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('sweep-b', 'sweep', 'a@sweep-b.test', ${SINCE}, 1), ('sweep-old', 'old', 'old@sweep-a.test', ${SINCE - 61}, 1)`,
    ).run();
    const queries = [];
    let budgetReads = 0;
    const traceQueries = () =>
        runInDurableObject(stub, (instance) => {
            const prepare = instance.env.DB.prepare.bind(instance.env.DB);
            vi.spyOn(instance.env.DB, "prepare").mockImplementation((sql) => {
                // The daily budget is read once per check, independently of the sweep.
                if (sql.includes("FROM quest_backup_spend")) budgetReads++;
                else if (!sql.includes("community_endpoint")) queries.push(sql);
                return prepare(sql);
            });
        });
    await traceQueries();
    const before = Date.now();
    await stub.check();
    // A second domain cannot start reading while the first is still updating.
    expect(queries.map((sql) => sql.split(" ")[0])).toEqual([
        "SELECT",
        "UPDATE",
        "UPDATE",
        "SELECT",
        "UPDATE",
    ]);
    expect(queries[0]).toContain("sweep-a.test");
    expect(queries[3]).toContain("sweep-b.test");
    const pending = await stored(stub, "quest-sweeps");
    expect(Object.keys(pending)).toHaveLength(2);
    expect(pending["sweep-a.test"].followup).toBe(false);
    expect(pending["sweep-a.test"].since).toBe(SINCE - 60);
    expect(pending["sweep-a.test"].dueAt).toBeGreaterThanOrEqual(
        before + 120_000,
    );
    await checks(stub, 3);
    expect(budgetReads).toBe(4);
    expect(queries).toHaveLength(5);
    expect(
        await env.DB.prepare(
            "SELECT count(*) AS n FROM user WHERE email LIKE '%@sweep-a.test' AND quest_pollen_restricted = 1",
        ).first("n"),
    ).toBe(201);

    await env.DB.prepare(
        "UPDATE user SET quest_pollen_restricted = 0 WHERE id = 'sweep-1'",
    ).run();
    await env.DB.prepare(
        `INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('sweep-late', 'late', 'late@sweep-a.test', ${SINCE + 600}, 1)`,
    ).run();
    await runInDurableObject(stub, async (_, state) => {
        for (const sweep of Object.values(pending)) sweep.dueAt = 0;
        await state.storage.put("quest-sweeps", pending);
    });
    // The follow-up survives a restart.
    vi.restoreAllMocks();
    await evictDurableObject(stub);
    queries.length = 0;
    await traceQueries();
    // The rolling window now starts later; the follow-up keeps the saved start.
    world.signups = [
        { domain: "sweep-a.test", accounts: 201, since: SINCE + 3600 },
    ];
    await stub.check();
    expect(queries.map((sql) => sql.split(" ")[0])).toEqual([
        "SELECT",
        "UPDATE",
        "SELECT",
    ]);
    expect(
        await env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'sweep-old'",
        ).first("quest_pollen_restricted"),
    ).toBeNull();
    expect(await stored(stub, "quest-sweeps")).toEqual({});
    expect(
        await env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'sweep-late'",
        ).first("quest_pollen_restricted"),
    ).toBe(1);
    expect(
        await env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'sweep-1'",
        ).first("quest_pollen_restricted"),
    ).toBe(0);
    const done = queries.length;
    world.signups = [
        { domain: "sweep-a.test", accounts: 201, since: 1_793_404_800 },
    ];
    await checks(stub, 3);
    expect(queries).toHaveLength(done);
    expect(await stored(stub, "quest-sweeps")).toEqual({});
});

it("posts signup cards during D1 failures and retries persisted work after the burst ends", async () => {
    const stub = watch();
    world.rows = OK;
    world.signups = [
        { domain: "retry.test", accounts: 31, since: 1_793_404_800 },
    ];
    await env.DB.prepare(
        `INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('retry', 'retry', 'a@retry.test', ${SINCE}, 1)`,
    ).run();
    await runInDurableObject(stub, (instance) => {
        vi.spyOn(instance.env.DB, "prepare").mockImplementation(() => {
            throw new Error("D1 unavailable");
        });
    });
    await stub.check();
    expect(
        world.writes.some(
            (w) => w.ok && w.text.includes("Restriction pending; Paid usable"),
        ),
    ).toBe(true);
    expect((await stored(stub, "quest-sweeps"))["retry.test"].followup).toBe(
        true,
    );
    expect(await stored(stub, "checkedAt")).toBeDefined();
    vi.restoreAllMocks();
    await evictDurableObject(stub);
    world.signups = [];
    await stub.check();
    expect(
        await env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'retry'",
        ).first("quest_pollen_restricted"),
    ).toBe(1);
    const pending = await stored(stub, "quest-sweeps");
    expect(pending["retry.test"].followup).toBe(false);
    await runInDurableObject(stub, async (_, state) => {
        pending["retry.test"].dueAt = 0;
        await state.storage.put("quest-sweeps", pending);
    });
    await stub.check();
    expect(await stored(stub, "quest-sweeps")).toEqual({});
});

it("alerts on three consecutive release failures and resumes across a restart and tied timestamps", async () => {
    const stub = watch();
    world.rows = OK;
    const since = SINCE + 86400;
    world.signups = [{ domain: "batch.test", accounts: 31, since }];
    await stub.check();
    await env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 501)
         INSERT INTO user (id, name, email, created_at, updated_at, quest_pollen_restricted)
         SELECT 'id'||i, 'name', i||'@batch.test', ${since}, 1, 1 FROM n`,
    ).run();
    const remaining = () =>
        env.DB.prepare(
            "SELECT count(*) AS n FROM user WHERE quest_pollen_restricted = 1 AND email LIKE '%@batch.test'",
        ).first("n");
    world.signups = [];
    await env.SETUP_HOLDS.put("release:batch.test", "released");
    await stub.check();
    const later = Date.now() + 3 * MINUTE;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await env.DB.prepare(
        "CREATE TRIGGER pause_release BEFORE UPDATE ON user WHEN OLD.email LIKE '%@batch.test' BEGIN SELECT RAISE(ABORT, 'private-account-detail'); END",
    ).run();
    try {
        await checks(stub, 2);
        expect(edits("m1").at(-1).text).toContain("DOMAIN RELEASE PENDING");
        const isNotice = (w) =>
            w.content?.includes("Signup release needs review");
        expect(posts(INFRA).filter(isNotice)).toHaveLength(0);
        await evictDurableObject(stub);
        world.failStatus = 400;
        world.fails = isNotice;
        expect((await stub.check()).failed).toBe(1);
        expect(await remaining()).toBe(501);
        const alert = edits("m1").at(-1).text;
        expect(alert).toContain("RELEASE NEEDS REVIEW");
        expect(alert).toContain("D1 constraint failed");
        expect(alert).toContain("Retrying automatically");
        expect(alert).not.toContain("private-account-detail");
        world.fails = () => false;
        await stub.check();
        await evictDurableObject(stub);
        await stub.check();
        const notices = posts(INFRA).filter(isNotice);
        expect(notices).toHaveLength(1);
        const notice = notices[0].content;
        expect(notice).toContain(MAINTAINERS);
        expect(notice).toContain("Signup release needs review for batch.test");
        expect(notice).toContain("/c1/m1>");
        expect(notice).not.toContain("private-account-detail");
    } finally {
        await env.DB.prepare("DROP TRIGGER pause_release").run();
    }
    await stub.check();
    expect(await remaining()).toBe(1);
    expect(edits("m1").at(-1).text).toContain("DOMAIN RELEASE PENDING");
    const { info } = (await stored(stub, "state")).open["signup:batch.test"];
    expect(info.release.failures).toBeUndefined();
    expect(info.release.reason).toBeUndefined();
    expect(info.release.notified).toBeUndefined();
    await runInDurableObject(stub, (instance) => {
        vi.spyOn(instance.env.SETUP_HOLDS, "get").mockRejectedValueOnce(
            new Error("KV unavailable"),
        );
    });
    await stub.check();
    const saved = (await stored(stub, "state")).open["signup:batch.test"];
    expect(saved.info.release).toEqual(info.release);
    expect(await remaining()).toBe(1);
    await evictDurableObject(stub);
    await stub.check();
    expect(await remaining()).toBe(0);
    await env.DB.prepare(
        "DELETE FROM user WHERE email LIKE '%@batch.test'",
    ).run();
    expect(edits("m1").at(-1).text).toContain("DOMAIN HOLD RELEASED");
});

it("waits for the pending sweep and leaves signups after the release cutoff restricted", async () => {
    const domain = "cutoff.test";
    const since = SINCE + 2 * 86400;
    await env.DB.prepare(
        `INSERT INTO user (id, name, email, created_at, updated_at, quest_pollen_restricted)
         VALUES ('at-cutoff', 'at', 'at@cutoff.test', ${since}, 1, 1),
                ('after-cutoff', 'after', 'after@cutoff.test', ${since + 1}, 1, 1)`,
    ).run();
    const flags = () =>
        env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id IN ('at-cutoff', 'after-cutoff') ORDER BY created_at",
        ).raw();
    const key = `signup:${domain}`;
    const info = { kind: "SIGNUP_BURST", domain, since, hold: "released" };
    const open = {
        [key]: {
            kind: info.kind,
            start: { domain, since },
            info: {
                ...info,
                hold: "releasing",
                release: { since, rowid: 0, until: since },
            },
        },
    };
    const found = { [key]: info };
    await trackDomainHolds(
        env,
        open,
        found,
        {},
        { [domain]: { since } },
        Date.now(),
    );
    expect(await flags()).toEqual([[1], [1]]);
    expect(found[key].hold).toBe("releasing");
    await trackDomainHolds(env, open, { [key]: info }, {}, {}, Date.now());
    expect(await flags()).toEqual([[0], [1]]);
});

it("cancels released-domain sweeps without overwriting account decisions", async () => {
    const stub = watch();
    world.rows = OK;
    world.signups = [
        { domain: "released.test", accounts: 31, since: 1_793_404_800 },
    ];
    // The burst's first account, created a second before its sign-up event.
    await env.DB.prepare(
        "INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('released', 'released', 'a@released.test', 1793404799, 1)",
    ).run();
    await stub.check();
    await env.SETUP_HOLDS.put("release:released.test", "unapproved");
    await stub.check();
    expect(edits("m1").at(-1).text).toContain("Check release marker");
    await env.SETUP_HOLDS.put("release:released.test", "released");
    world.signups[0].since += 3600;
    await stub.check();
    expect(edits("m1").at(-1).text).toContain("DOMAIN RELEASE PENDING");
    const restricted = () =>
        env.DB.prepare(
            "SELECT quest_pollen_restricted FROM user WHERE id = 'released'",
        ).first("quest_pollen_restricted");
    expect(await restricted()).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * MINUTE);
    await stub.check();
    expect(await restricted()).toBe(0);
    expect(edits("m1").at(-1).text).toContain("released by a maintainer");

    // A subsequent maintainer restriction is independent of the domain release.
    await env.DB.prepare(
        "UPDATE user SET quest_pollen_restricted = 1 WHERE id = 'released'",
    ).run();
    await stub.check();
    expect(await stored(stub, "quest-sweeps")).toEqual({});
    expect(await restricted()).toBe(1);
    expect(
        (await stored(stub, "state")).open["signup:released.test"],
    ).toBeUndefined();
    await env.SETUP_HOLDS.put("release:pre-released.test", "released");
    world.signups = [
        { domain: "pre-released.test", accounts: 31, since: 1_793_404_800 },
    ];
    await stub.check();
    expect(await stored(stub, "quest-sweeps")).toEqual({});
});

it("requires review when an old incident has lost its original start", async () => {
    const stub = watch();
    world.rows = OK;
    world.signups = [{ ...BURST[0], domain: "legacy.test" }];
    await stub.check();
    await runInDurableObject(stub, async (_, state) => {
        const saved = await state.storage.get("state");
        delete saved.open["signup:legacy.test"].start;
        await state.storage.put("state", saved);
    });
    await env.SETUP_HOLDS.put("release:legacy.test", "released");
    await stub.check();
    expect(edits("m1").at(-1).text).toContain(
        "Check release marker and hold start",
    );
    expect(
        (await stored(stub, "state")).open["signup:legacy.test"].info.release,
    ).toBeUndefined();
});

it("keeps a sign-up card open while sign-ups can't be read", async () => {
    const stub = watch();
    world.rows = OK;
    world.signups = [{ ...BURST[0], domain: "held-after-burst.test" }];
    await stub.check();
    // No switch: the burst holds its domain at once.
    expect(await env.SETUP_HOLDS.get("hold:held-after-burst.test")).toBe(
        "held",
    );
    world.signups = null;
    await checks(stub, 3);
    expect(world.writes.some((w) => w.color === GREEN)).toBe(false);
    world.signups = [];
    await stub.check();
    await settle(stub);

    const card = edits("m1");
    expect(card.at(-1).color).not.toBe(GREEN);
    expect(card.at(-1).text).toContain("31 in last reported burst");
    expect(card.at(-1).text).toContain("Domain hold active");
    await env.SETUP_HOLDS.put("release:held-after-burst.test", "released");
    await stub.check();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * MINUTE);
    await stub.check();
    await settle(stub);
    expect(edits("m1").at(-1).text).toContain("DOMAIN HOLD RELEASED");
    expect(edits("m1").at(-1).color).toBe(GREEN);
    expect(
        (await stored(stub, "state")).open["signup:held-after-burst.test"],
    ).toBeUndefined();
});

it("posts a sign-up card Discord refused, even after its burst ended", async () => {
    const stub = watch();
    await enableLogging(stub);
    world.rows = OK;
    world.signups = BURST;
    world.fails = (w) => w.method === "POST";
    await stub.check();
    world.signups = [];
    world.fails = () => false;
    await stub.check();
    await stub.check();
    await settle(stub);

    const posts = world.writes.filter((w) => w.ok && w.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain(
        "QUEST SPENDING RESTRICTED: domain farm.com",
    );
    expect(edits("m1").at(-1).text).toContain("31 in last reported burst");
    expect(JSON.parse(world.appends[0].init.body).key).toBe("");
    expect(JSON.stringify(world.appends)).not.toContain("farm.com");
    expect((await stored(stub, "state")).unposted).toEqual({});
});

it("retires saved review cards, retries failed edits, and keeps checking services", async () => {
    const stub = watch();
    world.rows = OK;
    await runInDurableObject(stub, async (_, state) => {
        await state.storage.put("state", {
            open: {
                "review:farm.com": {
                    kind: "REVIEW",
                    messageId: "old-review",
                    info: { domain: "farm.com" },
                },
            },
        });
        await state.storage.put("lines:old-review", { lines: [] });
    });
    world.fails = (w) => w.method === "PATCH";
    await stub.check();
    expect((await stored(stub, "state")).open["review:farm.com"]).toBeDefined();
    expect((await stored(stub, "state")).reviewsRetired).toBe(false);
    expect(await stored(stub, "checkedAt")).toBeDefined();
    world.fails = () => false;
    await stub.check();
    expect(edits("old-review").at(-1).text).toContain("REVIEW CLOSED");
    expect((await stored(stub, "state")).open).toEqual({});
    expect(await stored(stub, "lines:old-review")).toBeUndefined();
    expect(world.answers).toBe(0);
    expect((await stored(stub, "state")).reviewsRetired).toBe(true);
    await runInDurableObject(stub, (instance) => {
        vi.spyOn(instance, "retireReviews").mockImplementation(() => {
            throw new Error("completed retirement must not run again");
        });
    });
    await stub.check();
});

it("serves only /health, which reports the last check and never runs one", async () => {
    const get = (path) =>
        exports.default.fetch(`https://infra-watch.test${path}`);
    const checkedAt = async () =>
        (await (await get("/health")).json()).checkedAt;
    expect(await checkedAt()).toBeNull();
    expect(await checkedAt()).toBeNull();
    expect((await get("/")).status).toBe(404);

    world.rows = OK;
    const before = Date.now();
    await env.WATCH.get(env.WATCH.idFromName("main")).check();
    expect(await checkedAt()).toBeGreaterThanOrEqual(before);
});

const TEXT_BRIDGE = {
    bridge: "text",
    last_hour_requests: 40,
    last_hour_success: 90,
    median_requests: 10790,
    median_success: 97.4,
    last_hour_top_error: [],
    degraded: 1,
};

it("a legacy bridge card stays open through a failed read and a missing row, until it recovers", async () => {
    const stub = watch();
    world.rows = OK;
    // The hour's reading, as the reader saved it.
    const reading = (rows, hour = Math.floor(Date.now() / 3_600_000)) =>
        runInDurableObject(stub, (_, state) =>
            state.storage.put("legacy", { hour, rows }),
        );
    const card = async () => {
        await settle(stub);
        const open = (await stored(stub, "state")).open["legacy:text"];
        return open && edits(open.messageId);
    };
    await reading([TEXT_BRIDGE]);
    await stub.check();
    const id = (await stored(stub, "state")).open["legacy:text"].messageId;
    const posted = world.writes.find(
        (w) => w.ok && w.method === "POST" && w.text.includes("legacy"),
    );
    expect(posted.text).toContain("DEGRADED: legacy text bridge");

    // Tinybird fails on a new hour: the last reading stands.
    world.legacy = null;
    await reading([TEXT_BRIDGE], 0);
    await stub.check();
    expect(await card()).toBeTruthy();
    // No traffic in the whole window drops the row: still down.
    await reading([]);
    await stub.check();
    expect(await card()).toBeTruthy();
    // A reading above half its old medians closes it.
    await reading([{ ...TEXT_BRIDGE, last_hour_requests: 10500, degraded: 0 }]);
    await stub.check();
    await settle(stub);
    expect(await card()).toBeUndefined();
    expect(over(edits(id).at(-1))).toBe(true);
});

it("reads the legacy bridges once an hour, from 5 minutes past", async () => {
    const stub = watch();
    world.legacy = [TEXT_BRIDGE];
    const at = (h, m) => Date.UTC(2026, 9, 31, h, m);
    const read = (now) =>
        runInDurableObject(stub, (instance) => instance.legacy(now));
    // Started at 12:01: nothing known until 12:05, when the hour is in.
    expect(await read(at(12, 1))).toBeNull();
    expect(world.legacyReads).toBe(0);
    expect(await read(at(12, 5))).toEqual([TEXT_BRIDGE]);
    expect(await read(at(12, 59))).toEqual([TEXT_BRIDGE]);
    expect(world.legacyReads).toBe(1);
    // 13:00 to 13:04 keep the 12:05 reading.
    world.legacy = [{ ...TEXT_BRIDGE, last_hour_requests: 10500 }];
    expect(await read(at(13, 2))).toEqual([TEXT_BRIDGE]);
    expect(world.legacyReads).toBe(1);
    // A failed 13:05 read keeps it too, and 13:06 tries again.
    const fresh = world.legacy;
    world.legacy = null;
    expect(await read(at(13, 5))).toEqual([TEXT_BRIDGE]);
    world.legacy = fresh;
    expect(await read(at(13, 6))).toEqual(fresh);
    expect(world.legacyReads).toBe(3);
});

// A community text model in gen's catalog.
const community = (name, extra) => ({
    name,
    community: true,
    category: "text",
    ...extra,
});
// Each text model answers its probe's marker, naming the `reported` model
// if given; streams of the `broken` models never end. Image models answer an
// image.
const answers = (broken, reported) => (path, body) => {
    if (path !== "/v1/chat/completions")
        return Response.json({ data: [{ b64_json: btoa("x".repeat(200)) }] });
    const marker = body.messages[0].content.split(": ")[1];
    const answer = `data: ${JSON.stringify({ model: reported, choices: [{ delta: { content: marker } }] })}\n\n`;
    const done = broken(body.model) ? "" : "data: [DONE]\n\n";
    return new Response(answer + done, {
        headers: { "x-model-used": body.model },
    });
};
// A check, and the community cycle it started.
const cycled = async (stub) => {
    await healthyGpuPools();
    await stub.check();
    await runInDurableObject(stub, (instance) => instance.cycle);
};
// Half an hour on, with every saved time `ms` further back: each model's
// backoff and quiet periods.
const later = (stub, ms) =>
    runInDurableObject(stub, async (_, state) => {
        const saved = await state.storage.get("community");
        saved.at -= 30 * 60_000;
        for (const s of Object.values(saved.schedule)) s.lastAt -= ms;
        for (const key of Object.keys(saved.quiet)) saved.quiet[key] -= ms;
        await state.storage.put("community", saved);
    });
const COMMUNITY = "/api/webhooks/2/y";
const INFRA = "/api/webhooks/1/x";
const posts = (path) =>
    world.writes.filter((w) => w.ok && w.method === "POST" && w.path === path);
const MAINTAINERS = "<@304378879705874432> <@884468469452656732>";
const OWNER_O = "<@123456789012345678>";
// The agent tells every incident it gets, or only those `pick` keeps, one
// line each, by id.
const tells =
    (pick = () => true) =>
    ({ incidents }) =>
        Object.fromEntries(
            incidents.filter(pick).map((i) => [i.id, `${i.to}: ${i.id}`]),
        );
const HOURS = (n) => n * 60 * 60_000;

it("opens a sign-in card after three failing checks with a ping, keeps it while Tinybird can't say, and closes it once sessions come back", async () => {
    const stub = watch();
    const signin = async () => (await stored(stub, "state")).open?.signin;
    // Too few returns to judge, then failing for two checks only.
    world.signIn = [
        { provider: "github", started: 9, returned: 9, completed: 0 },
    ];
    await checks(stub, 3);
    world.signIn = [
        { provider: "github", started: 45, returned: 40, completed: 12 },
    ];
    await checks(stub, 2);
    expect(await signin()).toBeUndefined();
    await stub.check();
    const card = await signin();
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.text).toContain("FAILING: sign-in (GitHub, Google)");
    expect(post.text).toContain("GITHUB");
    expect(post.text).toContain("12 of 40 returns 30m (30%)");
    // The read fails: the card stays open.
    world.signIn = null;
    await stub.check();
    expect(await signin()).toBeDefined();
    world.signIn = [
        { provider: "github", started: 45, returned: 40, completed: 38 },
    ];
    await stub.check();
    await settle(stub);
    expect(await signin()).toBeUndefined();
    expect(over(edits(card.messageId).at(-1))).toBe(true);
});

it("opens a sign-in card from two failed Google probes without any traffic, probes every 5 minutes, and keeps probes out of the funnel", async () => {
    const stub = watch();
    const signin = async () => (await stored(stub, "state")).open?.signin;
    // Lets the next check probe again, as if 5 minutes had passed.
    const later = () =>
        runInDurableObject(stub, async (_instance, state) => {
            const probe = await state.storage.get("signinProbe");
            await state.storage.put("signinProbe", { ...probe, at: 0 });
        });
    world.signIn = [];
    world.authorize = (provider) =>
        new Response(null, {
            status: 302,
            headers: {
                location:
                    provider === "google"
                        ? "https://accounts.google.com/signin/oauth/error?authError=Cg5kZWxldGVkX2NsaWVudBIdVGhlIE9BdXRoIGNsaWVudCB3YXMgZGVsZXRlZC4gkQM"
                        : "https://github.com/login",
            },
        });
    // One failed probe is not enough, however many checks see it.
    await checks(stub, 4);
    expect(await signin()).toBeUndefined();
    expect(world.signInStarts).toEqual(["github 1", "google 1"]);
    await later();
    await checks(stub, 2);
    expect(await signin()).toBeUndefined();
    await stub.check();
    const card = await signin();
    const [post] = posts(INFRA);
    expect(post.text).toContain("GOOGLE");
    expect(post.text).toContain("test sign-in failed 2x:");
    expect(post.text).toContain("deleted_client");
    expect(post.text).not.toContain("GITHUB");
    // One working probe closes it.
    world.authorize = () =>
        new Response(null, {
            status: 302,
            headers: { location: "https://accounts.google.com/v3/signin" },
        });
    await later();
    await stub.check();
    await settle(stub);
    expect(await signin()).toBeUndefined();
    expect(over(edits(card.messageId).at(-1))).toBe(true);
});

it("counts a refused sign-in start as a failed probe, but not a rate limit", async () => {
    const stub = watch();
    const signin = async () => (await stored(stub, "state")).open?.signin;
    const later = () =>
        runInDurableObject(stub, async (_instance, state) => {
            const probe = await state.storage.get("signinProbe");
            await state.storage.put("signinProbe", { ...probe, at: 0 });
        });
    world.signIn = [];
    world.startStatus = 403;
    await stub.check();
    // A rate limit between two refusals neither counts nor resets.
    world.startStatus = 429;
    await later();
    await stub.check();
    world.startStatus = 403;
    await later();
    await checks(stub, 3);
    expect(await signin()).toBeDefined();
    const [post] = posts(INFRA);
    expect(post.text).toContain("sign-in start HTTP 403");
});

it("fails a probe whose authorize URL points anywhere but the provider", async () => {
    const stub = watch();
    const later = () =>
        runInDurableObject(stub, async (_instance, state) => {
            const probe = await state.storage.get("signinProbe");
            await state.storage.put("signinProbe", { ...probe, at: 0 });
        });
    world.signIn = [];
    world.authorizeUrl = { google: "https://example.org/authorize" };
    await stub.check();
    await later();
    await checks(stub, 3);
    const [post] = posts(INFRA);
    expect(post.text).toContain("GOOGLE");
    expect(post.text).toContain("no valid provider URL");
    expect(post.text).not.toContain("GITHUB");
});

it("opens an Enter card after three failed key checks, never for a refused key, and closes it once Enter answers", async () => {
    const stub = watch();
    const enter = async () => (await stored(stub, "state")).open?.enter;
    world.enter = 401;
    await checks(stub, 3);
    expect(await enter()).toBeUndefined();
    world.enter = 503;
    await checks(stub, 2);
    expect(await enter()).toBeUndefined();
    world.enter = "reset";
    await stub.check();
    const card = await enter();
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.text).toContain("DOWN: enter.pollinations.ai");
    expect(post.text).toContain("connection reset");
    expect(world.enterKey).toBe("Bearer probe-test");
    world.enter = 200;
    await stub.check();
    await settle(stub);
    expect(await enter()).toBeUndefined();
    expect(over(edits(card.messageId).at(-1))).toBe(true);
});

const enableLogging = (stub) =>
    runInDurableObject(stub, (instance) => {
        instance.env = {
            ...instance.env,
            TINYBIRD_INFRA_WATCH_APPEND_TOKEN: "append-only",
        };
    });

it("logs only confirmed card transitions and keeps Discord working when Tinybird refuses an append", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    await enableLogging(stub);
    world.enter = 429;
    world.receipt = false;
    await checks(stub, 3);
    expect(world.appends).toHaveLength(0);
    world.receipt = true;
    await checks(stub, 2);
    const { messageId } = (await stored(stub, "state")).open.enter;
    world.enter = 503;
    await checks(stub, 4);
    world.append = () => new Response("private", { status: 403 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    time.mockReturnValue(start + 2 * MINUTE);
    world.enter = 200;
    expect((await stub.check()).failed).toBe(0);
    await settle(stub);
    expect(over(edits(messageId).at(-1))).toBe(true);
    expect(error).toHaveBeenCalledWith("Infra Watch incident append failed");
    const { url, init } = world.appends[0];
    expect(url.searchParams.get("name")).toBe("infra_watch_event");
    expect(init.headers.authorization).toBe("Bearer append-only");
    expect(init.redirect).toBe("manual");
    const rows = world.appends.map(({ init }) => JSON.parse(init.body));
    expect(rows.every((r) => r.key === "enter.pollinations.ai")).toBe(true);
    expect(rows.map((r) => [r.incident_id, r.event, r.severity])).toEqual([
        [messageId, "opened", "degraded"],
        [messageId, "severity_changed", "critical"],
        [messageId, "recovered", "resolved"],
    ]);
    expect(rows[2].duration_seconds).toBe(120);
});

it("batches simultaneous incidents and reports quarantine without retrying", async () => {
    const stub = watch();
    await enableLogging(stub);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    world.append = () =>
        Response.json({ successful_rows: 1, quarantined_rows: 1 });
    world.early = [
        { minute: "2026-12-13 16:20:00", failures: 100, api_error: "private" },
    ];
    world.payments = [
        {
            kind: "not_credited",
            id: "private",
            at: "2026-12-13 16:20:00",
            amount_cents: 500,
        },
    ];
    await checks(stub, 2);
    expect(world.appends).toHaveLength(1);
    const lines = world.appends[0].init.body.split("\n");
    expect(lines.map((line) => JSON.parse(line).kind).sort()).toEqual([
        "EARLY_ERRORS",
        "PAYMENTS_FAILING",
    ]);
    expect(lines.join("")).not.toContain("private");
    expect(error).toHaveBeenCalledWith("Infra Watch incident append failed");
});

it("reports sustained Enter throttling as degraded and recovers after a successful probe", async () => {
    const stub = watch();
    world.enter = 429;
    await checks(stub, 3);
    const card = (await stored(stub, "state")).open.enter;
    const [post] = posts(INFRA);
    expect(post.text).toContain("DEGRADED: enter.pollinations.ai");
    expect(post.text).toContain("HTTP 429");
    expect(world.appends).toHaveLength(0);
    world.enter = 200;
    await stub.check();
    await settle(stub);
    expect(over(edits(card.messageId).at(-1))).toBe(true);
});

it("alerts on D1 overloads and sustained latency and needs a complete healthy window to recover", async () => {
    const stub = watch();
    const card = async () => (await stored(stub, "state")).open?.d1;
    const row = (minute, mean_ms, overloads = 0) => ({
        minute: `2026-12-04 10:${minute}:00`,
        mean_ms,
        overloads,
    });
    world.d1 = [row("01", 400), row("03", 400)];
    await stub.check();
    expect(await card()).toBeUndefined();
    world.d1 = [row("03", 400), row("04", 250)];
    await stub.check();
    const { messageId } = await card();
    expect(posts(INFRA)[0].text).toContain(
        "Mean latency ≥250 ms for consecutive minutes",
    );
    world.d1 = null;
    await stub.check();
    world.d1 = [];
    await stub.check();
    expect((await card()).messageId).toBe(messageId);
    world.d1 = [row("05", 125), row("06", 120), row("07", 100)];
    await stub.check();
    expect(await card()).toBeUndefined();
    world.d1 = [row("08", 125, 1)];
    await stub.check();
    expect((await card()).info.overloads).toBe(1);
});

it("opens a payments card on the first unpaid payment with a ping, keeps it while Tinybird can't say, and closes it once credited", async () => {
    const stub = watch();
    const payments = async () => (await stored(stub, "state")).open?.payments;
    await stub.check();
    expect(await payments()).toBeUndefined();
    world.payments = [
        {
            kind: "not_credited",
            id: "pi_3UZX8i7rcjS3l7tr1Scu896L",
            ref: "in_1UZX8g7rcjS3l7trEyyzuUj8",
            amount_cents: 1065,
            reason: "",
            n: 1,
            at: "2026-11-08 14:32:15",
        },
    ];
    await stub.check();
    const card = await payments();
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.text).toContain("FAILING: payments");
    expect(post.text).toContain("pi_3UZX8i7rcjS3l7tr1Scu896L");
    expect(post.text).toContain("in_1UZX8g7rcjS3l7trEyyzuUj8");
    // The read fails: the card stays open.
    world.payments = null;
    await stub.check();
    expect(await payments()).toBeDefined();
    // D1 records the auto top-up paid only in the transaction that credits the wallet.
    await env.DB.prepare(
        "INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('payer', 'payer', 'p@test.example', 1, 1)",
    ).run();
    await env.DB.prepare(
        "INSERT INTO stripe_auto_top_up_attempt (id, user_id, stripe_invoice_id, amount_usd, status) VALUES ('attempt', 'payer', ?, 10, 'paid')",
    )
        .bind(card.info.rows[0].ref)
        .run();
    world.payments = [];
    await stub.check();
    await settle(stub);
    expect(await payments()).toBeUndefined();
    expect(edits(card.messageId).at(-1).text).toContain("PAYMENT CREDITED");
});

it("clears an aged-out payment alert without claiming a wallet credit", async () => {
    const stub = watch();
    world.payments = [
        {
            kind: "not_credited",
            id: "pi_missing",
            ref: "in_unknown",
            amount_cents: 1000,
            reason: "",
            n: 1,
            at: "2026-11-08 14:32:15",
        },
    ];
    await stub.check();
    const card = (await stored(stub, "state")).open.payments;
    world.payments = [];
    await stub.check();
    await settle(stub);
    const last = edits(card.messageId).at(-1);
    expect(last.text).toContain("PAYMENT ALERT CLEARED");
    expect(last.text).not.toContain("PAYMENT CREDITED");
});

it("opens an early-errors card on the first bad minute with a ping, keeps it while Tinybird can't say, and closes it once the window is clean", async () => {
    const stub = watch();
    const early = async () => (await stored(stub, "state")).open?.early;
    // Quiet minutes and a lone failure open nothing.
    const quiet = {
        minute: "2026-11-08 15:20:00",
        failures: 3,
        d1_failures: 0,
    };
    world.early = [quiet];
    await stub.check();
    expect(await early()).toBeUndefined();
    // 8 Nov 2026 15:21 UTC, as it happened: one burst minute is enough.
    world.early = [
        quiet,
        {
            minute: "2026-11-08 15:21:00",
            failures: 236,
            d1_failures: 235,
            top_route: "/*",
        },
    ];
    await stub.check();
    const card = await early();
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.title).toBe("Database · D1 request failures");
    expect(post.text).toContain("236 failures in the worst minute");
    // The read fails: the card stays open.
    world.early = null;
    await stub.check();
    expect(await early()).toBeDefined();
    // The burst leaves the 30-minute window: the card closes.
    world.early = [];
    await stub.check();
    await settle(stub);
    expect(await early()).toBeUndefined();
    const last = edits(card.messageId).at(-1);
    expect(last.color).toBe(GREEN);
    expect(last.text).toContain("236 failures in the worst minute");
    expect(last.text).toContain("Recovered · 1 min");
    expect(last.text.match(/AI note/g)).toHaveLength(1);
    expect(last.text).toContain(`Line ${world.answers}.`);
});

it("opens a community monitor card when no cycle gets done for 90 minutes, says why, and closes it once one does", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 2, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.catalog = [community("community/o/a"), community("community/p/b")];
    // Gen refuses our probe key: every cycle fails and the models stay due.
    world.probe = () =>
        Response.json(
            { error: { message: "Insufficient balance" } },
            { status: 402 },
        );
    const open = async () =>
        (await stored(stub, "state")).open.community ?? null;
    for (let minutes = 0; minutes < 90; minutes += 30) {
        await cycled(stub);
        expect(await open()).toBeNull();
        clock += 30 * 60_000;
    }
    await cycled(stub);
    const card = await open();
    expect(card).not.toBeNull();
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.text).toContain("DOWN: community monitor");
    expect(post.text).toContain("probe key refused (402)");
    expect(world.probes).toHaveLength(8);
    // The key works again: the next cycle gets done and the card closes.
    world.probe = answers(() => false, "gemini-3-flash");
    clock += 30 * 60_000;
    await cycled(stub);
    clock += 60_000;
    await stub.check();
    await settle(stub);
    expect(await open()).toBeNull();
    expect(over(edits(card.messageId).at(-1))).toBe(true);
});

it("opens the community monitor card for a revoked key with one model due", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 2, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.catalog = [community("community/o/a")];
    world.probe = () => Response.json({}, { status: 401 });
    for (let i = 0; i < 4; i++) {
        await cycled(stub);
        clock += 30 * 60_000;
    }
    const [post] = posts(INFRA);
    expect(post.text).toContain("probe key refused (401)");
});

it("counts a cycle whose post Discord rejects as failed, and says so", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 2, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.catalog = [community("community/o/m")];
    // Its stream breaks every time; the community webhook is gone (404).
    world.probe = answers(() => true, "x");
    world.agent = tells();
    world.fails = (w) => w.path === COMMUNITY;
    world.failStatus = 404;
    await cycled(stub);
    // Its second broken probe, after the doubled backoff, makes it due.
    clock += HOURS(48);
    // Each cycle tries it, and Discord rejects it three times.
    for (let i = 0; i < 3; i++) {
        await cycled(stub);
        clock += 30 * 60_000;
    }
    expect(posts(INFRA)).toHaveLength(0);
    await cycled(stub);
    const [card] = posts(INFRA);
    expect(card.content).toBe(MAINTAINERS);
    expect(card.text).toContain("Discord rejected a community message");
});

it("tells nothing for a slow, healthy cycle right after a pause", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 2, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.catalog = [community("community/o/m")];
    world.probe = answers(() => false, "x");
    await cycled(stub);
    // A day and an hour of pause, then a probe still answering a minute on.
    clock += HOURS(25);
    let answer;
    world.probe = (path, body) =>
        new Promise((resolve) => {
            answer = () => resolve(answers(() => false, "x")(path, body));
        });
    await stub.check();
    await vi.waitFor(() => expect(answer).toBeDefined());
    clock += 60_000;
    await stub.check();
    expect((await stored(stub, "state")).open.community).toBeUndefined();
    // The answer resolves inside the object, which owns its I/O.
    await runInDurableObject(stub, async (instance) => {
        answer();
        await instance.cycle;
    });
});

it("keeps a stuck cycle's card open until a cycle works, even when the stuck one then fails", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 2, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.catalog = [community("community/o/a"), community("community/p/b")];
    const waiting = [];
    world.probe = () => new Promise((resolve) => waiting.push(resolve));
    await stub.check();
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    clock += HOURS(3);
    await stub.check();
    const open = async () =>
        (await stored(stub, "state")).open.community ?? null;
    expect(await open()).not.toBeNull();
    // The stuck cycle then fails, and so do the next: gen refuses the key.
    world.probe = () => Response.json({}, { status: 402 });
    await runInDurableObject(stub, async (instance) => {
        for (const resolve of waiting)
            resolve(Response.json({}, { status: 402 }));
        await instance.cycle;
    });
    clock += 60_000;
    await stub.check();
    expect(await open()).not.toBeNull();
    // A working cycle closes it.
    world.probe = answers(() => false, "x");
    clock += 30 * 60_000;
    await cycled(stub);
    clock += 60_000;
    await stub.check();
    expect(await open()).toBeNull();
});

it("posts the weekly eval's score gaps to the maintainers once per run", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 2, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    world.catalog = [community("community/o/a")];
    world.probe = answers(() => false, "x");
    world.agent = tells();
    world.evals = {
        runs: [
            {
                id: "2026-11-02",
                date: "2026-11-02T03:00:00Z",
                gaps: [
                    {
                        model: "community/o/a",
                        rate: 0.1,
                        twin: "a",
                        twinRate: 0.6,
                    },
                ],
            },
        ],
    };
    await cycled(stub);
    const [card] = posts(INFRA);
    expect(card.content).toBe(MAINTAINERS);
    expect(card.text).toContain("COMMUNITY MODELS: SCORE GAP");
    expect(card.text).toContain("o/a 10% vs a 60%");
    expect(posts(COMMUNITY)).toHaveLength(0);
    clock += 30 * 60_000;
    await cycled(stub);
    expect(posts(INFRA)).toHaveLength(1);
});

it("tells owners of a model failing with a server error or without an image twice in a row", async () => {
    const stub = watch();
    world.catalog = [
        community("community/o/down"),
        community("community/o/img", { category: "image" }),
    ];
    // The text model answers 502; the image model answers without an image.
    world.probe = (path) =>
        path === "/v1/chat/completions"
            ? new Response("bad gateway", { status: 502 })
            : Response.json({ data: [] });
    world.agent = tells();
    await cycled(stub);
    expect(world.agentFacts).toHaveLength(0);
    await later(stub, HOURS(48));
    await cycled(stub);
    expect(
        world.agentFacts[0].incidents.map((i) => [i.model, i.error]),
    ).toEqual([
        ["community/o/down", "HTTP 502"],
        ["community/o/img", "answer without a valid image"],
    ]);
    const told = posts(COMMUNITY);
    expect(told.map((w) => w.content)).toEqual([OWNER_O, OWNER_O]);
    expect(told[0].text).toMatch(/│ ERROR {3}HTTP 502 +│/);
});

it("tells a failure again only once a probe after the telling still finds it", async () => {
    const stub = watch();
    world.catalog = [community("community/o/down")];
    world.probe = () => new Response("bad gateway", { status: 502 });
    world.agent = tells();
    await cycled(stub);
    await later(stub, HOURS(48));
    await cycled(stub);
    expect(posts(COMMUNITY)).toHaveLength(1);
    // Past the quiet day, two failures back the next probe off to 96 hours:
    // nothing new to tell yet.
    await later(stub, HOURS(25));
    await cycled(stub);
    expect(posts(COMMUNITY)).toHaveLength(1);
    // The next probe still fails: told again.
    await later(stub, HOURS(72));
    await cycled(stub);
    expect(posts(COMMUNITY)).toHaveLength(2);
});

it("never tells an old failure again once the model works and stops being probed", async () => {
    const stub = watch();
    world.catalog = [community("community/o/down")];
    world.probe = () => new Response("bad gateway", { status: 502 });
    world.agent = tells();
    await cycled(stub);
    await later(stub, HOURS(48));
    await cycled(stub);
    expect(posts(COMMUNITY)).toHaveLength(1);
    // Real traffic works again, so no probe is due; a week on, the quiet
    // period is forgotten, and the last probes still say 502.
    world.regular = [row(40, 40, "community/o/down")];
    await later(stub, HOURS(8 * 24));
    await cycled(stub);
    expect(posts(COMMUNITY)).toHaveLength(1);
});

it("probes due models by Thomas's rule, and calls the agent only with incidents, through its own key", async () => {
    const stub = watch();
    world.catalog = [
        { name: "a/model", category: "text" },
        community("community/o/broken"),
        community("community/p/busy", { health: { success_rate: 100 } }),
        community("community/o/agent", { agent: true }),
    ];
    world.regular = [
        // Used and failing: due.
        { ...row(0, 1, "community/o/broken"), errors_5xx: 1 },
        {
            model: "community/p/busy",
            is_rollup: 1,
            total_requests: 30,
            status_2xx: 30,
            errors_4xx: 0,
            errors_5xx: 0,
        },
    ];
    world.probe = answers(() => true);
    world.agent = tells();
    // A first broken stream: probed, nothing to tell yet.
    await cycled(stub);
    expect(world.probes).toEqual(["/v1/chat/completions community/o/broken"]);
    expect(world.agentFacts).toHaveLength(0);

    // The second in a row, after the backoff: one incident for its owner.
    await later(stub, HOURS(48));
    await cycled(stub);
    expect(world.agentKeys).toEqual(["Bearer agent-test"]);
    expect(world.agentFacts[0].incidents).toEqual([
        {
            id: "1",
            kind: "stream",
            to: "community",
            model: "community/o/broken",
            error: "stream is missing [DONE]",
        },
    ]);
    const [told] = posts(COMMUNITY);
    expect(told.content).toBe(OWNER_O);
    expect(told.text).toMatch(
        /^```ansi\n┌─ .*COMMUNITY MODEL BROKEN: PUBLISHER'S ENDPOINT[\s\S]*│ MODEL {3}o\/broken +│[\s\S]*\n```\ncommunity: 1\n\nPublishers see .*My Models/,
    );

    // Told: its next probe waits out the doubled backoff, 96 hours, past
    // the quiet day, so nothing is probed or told within the day, nor once
    // the quiet day is over, and the probe after it tells it again.
    await later(stub, HOURS(23));
    await cycled(stub);
    expect(world.probes).toHaveLength(2);
    expect(world.agentFacts).toHaveLength(1);
    await later(stub, HOURS(25));
    await cycled(stub);
    expect(world.probes).toHaveLength(2);
    expect(world.agentFacts).toHaveLength(1);
    await later(stub, HOURS(48));
    await cycled(stub);
    expect(world.probes).toHaveLength(3);
    expect(world.agentFacts).toHaveLength(2);

    // Then nobody calls it: never probed again, and its old failure is not
    // told again once its quiet week ends.
    world.regular = world.regular.filter(
        (r) => r.model !== "community/o/broken",
    );
    await later(stub, HOURS(8 * 24));
    await cycled(stub);
    expect(world.probes).toHaveLength(3);
    expect(world.agentFacts).toHaveLength(2);
});

it("starts quiet periods only for incidents in a delivered post; the rest stay pending", async () => {
    const stub = watch();
    world.catalog = [community("community/o/a"), community("community/p/b")];
    world.probe = answers(() => true);
    await cycled(stub);
    await later(stub, HOURS(48));
    // Both broke twice; an answer leaving p/b out posts nothing.
    world.agent = tells((i) => i.model === "community/o/a");
    await cycled(stub);
    expect(posts(COMMUNITY)).toHaveLength(0);
    expect((await stored(stub, "community")).error).toBe(
        "the agent gave no line for every incident",
    );
    // Both still pending; Discord refuses the post telling p/b.
    world.agent = tells();
    world.fails = (w) => w.path === COMMUNITY && w.text.includes("p/b");
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts[1].incidents.map((i) => i.model)).toEqual([
        "community/o/a",
        "community/p/b",
    ]);
    expect(posts(COMMUNITY)).toHaveLength(1);
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts[2].incidents.map((i) => i.model)).toEqual([
        "community/p/b",
    ]);
    // Still pending, and told once Discord takes it.
    world.fails = () => false;
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts[3].incidents.map((i) => i.model)).toEqual([
        "community/p/b",
    ]);
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts).toHaveLength(4);
}, 15_000);

it("posts each community incident as its own message, pinging only its owner", async () => {
    const stub = watch();
    world.catalog = [community("community/o/a"), community("community/p/b")];
    world.probe = answers(() => true);
    world.agent = tells();
    await cycled(stub);
    await later(stub, HOURS(48));
    const told = () =>
        posts(COMMUNITY).map((p) => [
            p.content,
            p.text.match(/MODEL {3}(\S+)/)[1],
        ]);
    // Discord refuses p's message only: o's is told, p's stays pending.
    world.fails = (w) => w.path === COMMUNITY && w.text.includes("p/b");
    await cycled(stub);
    expect(told()).toEqual([[OWNER_O, "o/a"]]);
    world.fails = () => false;
    await later(stub, 0);
    await cycled(stub);
    expect(told()).toEqual([
        [OWNER_O, "o/a"],
        ["p", "p/b"],
    ]);
}, 15_000);

it("sends a stream broken for three owners' working models at once to the maintainers, pinging no owner", async () => {
    const stub = watch();
    world.catalog = ["community/a/x", "community/b/y", "community/c/z"].map(
        (n) => community(n),
    );
    world.probe = answers(() => false);
    world.agent = tells();
    await cycled(stub);
    // Working, then eight days on all three break the same way: a probe
    // that worked is kept past a week.
    world.probe = answers(() => true);
    await later(stub, HOURS(8 * 24));
    await cycled(stub);
    expect(world.agentFacts[0].incidents).toEqual([
        {
            id: "1",
            kind: "shared",
            to: "maintainers",
            error: "stream is missing [DONE]",
            models: ["community/a/x", "community/b/y", "community/c/z"],
        },
    ]);
    const [told] = posts(INFRA).filter((w) =>
        w.text.includes("COMMUNITY MODELS: LIKELY A GEN PROBLEM"),
    );
    expect(told.content).toBe(MAINTAINERS);
    expect(posts(COMMUNITY)).toHaveLength(0);
});

it("tells each owner the day's listing changes once, moving the saved set only once every card is delivered", async () => {
    const stub = watch();
    const model = (name, success_rate) =>
        community(name, {
            health: { success_rate, listed: success_rate > 80 },
        });
    world.probe = answers(() => false);
    world.catalog = [
        model("community/o/a", 40),
        model("community/o/b", 95),
        model("community/p/c", 95),
    ];
    world.shown = [model("community/o/b", 95), model("community/p/c", 95)];
    // The first day only saves the set.
    await cycled(stub);
    expect((await stored(stub, "listings")).filtered).toEqual([
        "community/o/a",
    ]);

    // The next day a recovers, and b and c get filtered; Discord refuses
    // p's card.
    world.catalog = [
        model("community/o/a", 90),
        model("community/o/b", 30),
        model("community/p/c", 30),
    ];
    world.shown = [model("community/o/a", 90)];
    await runInDurableObject(stub, async (_, state) => {
        const saved = await state.storage.get("listings");
        await state.storage.put("listings", { ...saved, day: "2000-01-01" });
    });
    world.agent = tells();
    world.fails = (w) => w.path === COMMUNITY && w.text.includes("p/c");
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts.at(-1).incidents).toEqual([
        {
            id: "1",
            kind: "listings",
            to: "community",
            newly: [{ model: "community/o/b", health: 30 }],
            back: [{ model: "community/o/a", health: 90 }],
        },
        {
            id: "2",
            kind: "listings",
            to: "community",
            newly: [{ model: "community/p/c", health: 30 }],
            back: [],
        },
    ]);
    expect((await stored(stub, "listings")).day).toBe("2000-01-01");
    // Each card pings its owner once.
    const [toO] = posts(COMMUNITY);
    expect(toO.content).toBe(OWNER_O);
    expect(toO.text).toMatch(/HIDDEN OR BACK[\s\S]*o\/b/);
    expect(toO.text).not.toContain("p/c");

    // The next cycle tells only p: the set moves on, and it isn't told
    // again.
    world.fails = () => false;
    await later(stub, 0);
    await cycled(stub);
    expect(
        world.agentFacts.at(-1).incidents.map((i) => i.newly[0].model),
    ).toEqual(["community/p/c"]);
    expect((await stored(stub, "listings")).filtered).toEqual([
        "community/o/b",
        "community/p/c",
    ]);
    expect(posts(COMMUNITY).map((w) => w.content)).toEqual([OWNER_O, "p"]);
    const calls = world.agentFacts.length;
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts).toHaveLength(calls);
});

it("keeps the day's listing changes through a retry, so a model hidden and back before it is still told back", async () => {
    const stub = watch();
    const model = (name, success_rate) =>
        community(name, {
            health: { success_rate, listed: success_rate > 80 },
        });
    const nextDay = async (catalog) => {
        world.catalog = catalog;
        world.shown = catalog.filter((m) => m.health.listed);
        await runInDurableObject(stub, async (_, state) => {
            const saved = await state.storage.get("listings");
            await state.storage.put("listings", {
                ...saved,
                day: "2000-01-01",
            });
        });
        await later(stub, 0);
        await cycled(stub);
    };
    world.probe = answers(() => false);
    world.catalog = [model("community/o/a", 95), model("community/p/c", 95)];
    world.shown = world.catalog;
    await cycled(stub);
    // Both get filtered; Discord refuses p's card.
    world.agent = tells();
    world.fails = (w) => w.path === COMMUNITY && w.text.includes("p/c");
    await nextDay([model("community/o/a", 30), model("community/p/c", 30)]);
    // a is listed again before the retry, which tells p.
    world.fails = () => false;
    world.catalog = [model("community/o/a", 90), model("community/p/c", 30)];
    world.shown = [world.catalog[0]];
    await later(stub, 0);
    await cycled(stub);
    expect(posts(COMMUNITY).map((w) => w.content)).toEqual([OWNER_O, "p"]);
    // The next day o hears that a is back.
    await nextDay(world.catalog);
    expect(world.agentFacts.at(-1).incidents).toEqual([
        {
            id: "1",
            kind: "listings",
            to: "community",
            newly: [],
            back: [{ model: "community/o/a", health: 90 }],
        },
    ]);
});

it("keeps a shared failure the maintainers didn't get as gen's, past 4 hours and without new probes", async () => {
    const stub = watch();
    world.catalog = ["community/a/x", "community/b/y", "community/c/z"].map(
        (n) => community(n),
    );
    world.probe = answers(() => false);
    world.agent = tells();
    await cycled(stub);
    world.probe = answers(() => true);
    world.fails = (w) => w.path === INFRA;
    await later(stub, HOURS(24));
    await cycled(stub);
    // 5 hours on, before their backoff ends: still one incident for the
    // maintainers, none for the owners.
    world.fails = () => false;
    await later(stub, HOURS(5));
    await cycled(stub);
    expect(world.probes).toHaveLength(6);
    expect(world.agentFacts[1].incidents.map((i) => i.kind)).toEqual([
        "shared",
    ]);
    expect(posts(COMMUNITY)).toHaveLength(0);
}, 15_000);

it("keeps a refused fallback notice after its rescues leave the 4-hour window", async () => {
    const stub = watch();
    const leaning = "community/o/leaning";
    world.catalog = [community(leaning), community("community/o/fallback")];
    world.regular = [
        { model: leaning, is_rollup: 1, status_2xx: 40, fallback_rescues: 30 },
        {
            model: leaning,
            is_rollup: 0,
            fallback_used: true,
            model_used: "community/o/fallback",
            fallback_rescues: 30,
        },
    ];
    world.probe = answers(() => false);
    world.agent = tells();
    world.fails = (w) => w.path === COMMUNITY;
    await cycled(stub);
    // The rescues are out of the window; the notice is still pending, and
    // told once Discord takes it.
    world.regular = [];
    world.fails = () => false;
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts[1].incidents).toMatchObject([
        {
            kind: "fallback",
            model: leaning,
            snapshots: [{ rescued: 30, successes: 40 }],
        },
    ]);
    expect(posts(COMMUNITY)).toHaveLength(1);
    await later(stub, 0);
    await cycled(stub);
    expect(world.agentFacts).toHaveLength(2);
}, 15_000);

// Owner o's text proxies in D1, each asking its upstream for
// gemini-3-flash.
const proxies = (names, visibility = "public") =>
    env.DB.batch([
        env.DB.prepare(
            "INSERT OR IGNORE INTO user (id, name, email, github_username, created_at, updated_at) VALUES ('owner-o', 'o', 'o@owner.test', 'o', 1, 1)",
        ),
        ...names.map((name) =>
            env.DB.prepare(
                "INSERT OR REPLACE INTO community_endpoint (id, owner_user_id, name, title, base_url, upstream_model, visibility) VALUES (?, 'owner-o', ?, ?, 'https://upstream.test', 'gemini-3-flash', ?)",
            ).bind(name, name, name, visibility),
        ),
    ]);
const runs = async (stub) => (await stored(stub, "community")).served;

it("pings an owner by the Discord account linked on Enter ahead of the list, and by the list when D1 can't be read", async () => {
    await proxies(["broken"]);
    await env.DB.prepare(
        "INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES ('discord-o', '987654321098765432', 'discord', 'owner-o', 1, 1)",
    ).run();
    world.catalog = [community("community/o/broken")];
    world.probe = answers(() => true);
    world.agent = tells();
    // The second broken stream in a row is told.
    const told = async (stub) => {
        await cycled(stub);
        await later(stub, HOURS(48));
        await cycled(stub);
        return posts(COMMUNITY).at(-1);
    };
    // The list has o as 123456789012345678; the account o linked wins.
    const linked = await told(watch());
    expect([linked.content, linked.users]).toEqual([
        "<@987654321098765432>",
        ["987654321098765432"],
    ]);
    const stub = watch();
    await runInDurableObject(stub, (instance) => {
        const prepare = instance.env.DB.prepare.bind(instance.env.DB);
        vi.spyOn(instance.env.DB, "prepare").mockImplementation((sql) => {
            if (sql.includes("'discord'")) throw new Error("D1 unavailable");
            return prepare(sql);
        });
    });
    const listed = await told(stub);
    expect([listed.content, listed.users]).toEqual([
        OWNER_O,
        ["123456789012345678"],
    ]);
});

it("compares only fresh probes of listed proxies that answered themselves with a model name", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 1, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    await proxies(["m", "fallback", "anonymous", "unnamed"]);
    world.catalog = ["m", "fallback", "anonymous", "unnamed", "unlisted"].map(
        (name) => community(`community/o/${name}`),
    );
    world.probe = (path, body) => {
        const name = body.model.split("/").pop();
        const response = answers(
            () => false,
            name === "unnamed" ? undefined : "llama-3.1-8b",
        )(path, body);
        if (name === "fallback")
            response.headers.set("x-model-used", "community/o/other");
        if (name === "anonymous") response.headers.delete("x-model-used");
        return response;
    };
    await cycled(stub);
    expect(await runs(stub)).toEqual({
        "community/o/m": {
            declared: "gemini-3-flash",
            served: "llama-3.1-8b",
            id: expect.any(String),
            streak: 1,
        },
    });
    // Half an hour on, no probe is due: a saved probe never counts again.
    clock += 30 * 60_000;
    await cycled(stub);
    expect((await runs(stub))["community/o/m"].streak).toBe(1);
    clock += HOURS(24);
    await cycled(stub);
    expect((await runs(stub))["community/o/m"].streak).toBe(2);
});

// A public registration is stored private with its publication queued; gen
// lists it once that takes effect three hours on, and the stored row still
// says private. Gen's catalog decides; infra-watch never reads visibility.
it("checks a newly published proxy once gen lists it and it is called, and tells nothing before", async () => {
    const stub = watch();
    const queued = Date.UTC(2026, 10, 1, 10, 5);
    let clock = queued + HOURS(1);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    await proxies(["new"], "private");
    world.probe = answers(() => false, "llama-3.1-8b");
    world.agent = tells();
    // Within the delay gen doesn't list it: never probed, nothing told.
    world.catalog = [];
    await cycled(stub);
    expect(world.probes).toEqual([]);
    expect(await runs(stub)).toEqual({});
    // Listed from three hours on, but nobody calls it: still never probed.
    clock = queued + HOURS(3);
    world.catalog = [community("community/o/new")];
    world.regular = [];
    await cycled(stub);
    expect(world.probes).toEqual([]);
    // Once it has real traffic: two probes in a row, then told.
    world.regular = null;
    clock += 30 * 60_000;
    await cycled(stub);
    clock += HOURS(24);
    await cycled(stub);
    expect(world.probes).toEqual([
        "/v1/chat/completions community/o/new",
        "/v1/chat/completions community/o/new",
    ]);
    expect(posts(INFRA).map((p) => p.content)).toEqual([MAINTAINERS]);
});

it("tells a served-model mismatch to the maintainers once due, however long delivery fails, and again only on a new probe", async () => {
    const stub = watch();
    let clock = Date.UTC(2026, 10, 1, 10, 5);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    await proxies(["m"]);
    world.catalog = [community("community/o/m")];
    world.probe = answers(() => false, "llama-3.1-8b");
    world.agent = tells();
    // Two probes in a row report another name while Discord is down.
    world.fails = () => true;
    await cycled(stub);
    clock += HOURS(24);
    await cycled(stub);
    expect(posts(INFRA)).toHaveLength(0);
    // Eight days on, busy and healthy so never probed since, it is still
    // due.
    world.fails = () => false;
    world.regular = [row(40, 40, "community/o/m")];
    clock += HOURS(8 * 24);
    await cycled(stub);
    expect(world.agentFacts.at(-1).incidents).toEqual([
        {
            id: "1",
            kind: "mismatch",
            to: "maintainers",
            model: "community/o/m",
            declared: "gemini-3-flash",
            served: "llama-3.1-8b",
        },
    ]);
    expect(posts(INFRA).map((p) => p.content)).toEqual([MAINTAINERS]);
    // After its quiet week it is told again only once a new probe reports it.
    clock += HOURS(8 * 24);
    await cycled(stub);
    expect(posts(INFRA)).toHaveLength(1);
    // Failing real traffic makes it due again.
    world.regular = null;
    clock += HOURS(1);
    await cycled(stub);
    expect(posts(INFRA)).toHaveLength(2);
}, 15_000);

it("a stale feed opens after 3 checks with a ping, survives a failed read, and closes once fresh", async () => {
    const stub = watch();
    world.rows = OK;
    world.freshness = [
        { source: "error_event", age_seconds: 20 },
        { source: "product_event", age_seconds: 1200 },
    ];
    await checks(stub, 2);
    expect((await stored(stub, "state")).open?.["stale:product_event"]).toBe(
        undefined,
    );
    await stub.check();
    await settle(stub);
    const { messageId } = (await stored(stub, "state")).open[
        "stale:product_event"
    ];
    const posted = world.writes.find((w) => w.ok && w.method === "POST");
    expect(posted.title).toBe("Enter feed (product_event) · Missing updates");
    expect(edits(messageId).at(-1).text).toContain("**AI note** · Line 1.");
    expect(posted.text).toContain("20 min ago");
    expect(posted.users.length).toBeGreaterThan(0);

    // Tinybird fails: the card stays open.
    world.freshness = null;
    await stub.check();
    expect(
        (await stored(stub, "state")).open["stale:product_event"],
    ).toBeTruthy();

    world.freshness = [];
    await stub.check();
    expect(
        (await stored(stub, "state")).open["stale:product_event"],
    ).toBeDefined();
    world.freshness = [{ source: "product_event", age_seconds: 5 }];
    await stub.check();
    await settle(stub);
    expect((await stored(stub, "state")).open["stale:product_event"]).toBe(
        undefined,
    );
    expect(edits(messageId).at(-1).text).toContain("Fresh update received");
});

it("checks D1 every minute and confirms stale copies against the full history", async () => {
    const stub = watch();
    world.rows = OK;
    const copy = (age_seconds) => ({ source: "d1_copy", age_seconds });
    const key = "stale:d1_copy";
    world.recent = [copy(21600)];
    await stub.check();
    expect(world.freshnessReads).toEqual(["21600"]);

    // One incomplete table makes the short query return an epoch-sized age.
    world.recent = [copy(1700000000)];
    world.freshness = [copy(21601)];
    await checks(stub, 2);
    expect((await stored(stub, "state")).open?.[key]).toBeUndefined();
    await stub.check();
    await settle(stub);
    expect(world.freshnessReads.slice(1)).toEqual([
        "21600",
        null,
        "21600",
        null,
        "21600",
        null,
    ]);
    expect((await stored(stub, "state")).open[key].info.ageSeconds).toBe(21601);

    // A failed full read is neither a recovery nor a reason to lose other alerts.
    world.freshness = null;
    world.recent.push({ source: "product_event", age_seconds: 1200 });
    await checks(stub, 3);
    const open = (await stored(stub, "state")).open;
    expect(open[key].info.ageSeconds).toBe(21601);
    expect(open["stale:product_event"]).toBeDefined();

    // The full read can also confirm recovery if the short read failed.
    world.recent = null;
    world.freshness = [copy(60)];
    await stub.check();
    expect((await stored(stub, "state")).open[key]).toBeUndefined();
    expect(world.freshnessReads.slice(-2)).toEqual(["21600", null]);
});

it("a gen cron whose heartbeat is too old opens a stale card; one that never beat is skipped", async () => {
    const stub = watch();
    world.rows = OK;
    await env.GEN_KV.put(
        "heartbeat:community-catalog",
        String(Date.now() - 10 * 60_000),
    );
    await env.GEN_KV.put("heartbeat:sandbox-keeper", String(Date.now()));
    await checks(stub, 3);
    await settle(stub);
    const { open } = await stored(stub, "state");
    expect(Object.keys(open).filter((key) => key.startsWith("stale:"))).toEqual(
        ["stale:community-catalog"],
    );
    const posted = world.writes.find((w) => w.ok && w.method === "POST");
    expect(posted.title).toBe(
        "community model catalog refresh · Missing updates",
    );

    await env.GEN_KV.delete("heartbeat:sandbox-keeper");
    await env.GEN_KV.put("heartbeat:community-catalog", String(Date.now()));
    await stub.check();
    await settle(stub);
    expect((await stored(stub, "state")).open["stale:community-catalog"]).toBe(
        undefined,
    );
});

it("alerts once for confirmed backup failure, holds on missing data, then edits the same card on recovery", async () => {
    const stub = watch();
    const host = "ds-backup.test";
    const key = `backup:route:${host}`;
    const report = async (status, confirmed) => {
        await env.GEN_KV.put(
            gpuBackupKey("production"),
            JSON.stringify({
                at: Date.now(),
                routes: { [host]: { status, confirmed } },
            }),
        );
        await stub.check();
        await settle(stub);
    };
    await report(403, false);
    await checks(stub, 3);
    expect((await stored(stub, "state")).open[key]).toBeUndefined();
    await report(525, true);
    const { messageId } = (await stored(stub, "state")).open[key];
    const posted = world.writes.find((w) => w.ok && w.method === "POST");
    expect(posted.text).toContain(host);
    expect(posted.text).toContain("HTTP 525");
    expect(posted.users.length).toBeGreaterThan(0);
    await env.GEN_KV.delete(gpuBackupKey("production"));
    await stub.check();
    expect((await stored(stub, "state")).open[key].messageId).toBe(messageId);
    await report(204, false);
    expect((await stored(stub, "state")).open[key]).toBeUndefined();
    expect(edits(messageId).at(-1).text).toContain("BACKUP RESTORED");
    expect(world.posts).toBe(1);
});

it("distinguishes a retired backup from a successful probe", async () => {
    const stub = watch();
    const put = async (routes) => {
        await env.GEN_KV.put(
            gpuBackupKey("production"),
            JSON.stringify({ at: Date.now(), routes }),
        );
        await stub.check();
        await settle(stub);
    };
    await put({ "klein.test": { status: 0, confirmed: true } });
    const { messageId } = (await stored(stub, "state")).open[
        "backup:route:klein.test"
    ];
    await put({});
    expect(edits(messageId).at(-1).text).toContain("BACKUP DISABLED");
});

it("an expired GPU opens a ping after three checks; failed reads interrupt three-check recovery", async () => {
    const stub = watch();
    const key = "gpu:sana";
    await gpuHeartbeat("sana", "sana2", Date.now() - 180_000);
    // A fresh staging GPU must not cover a missing production worker.
    await gpuHeartbeat("sana", "staging", Date.now(), "staging");
    await checks(stub, 2);
    expect((await stored(stub, "state")).open[key]).toBeUndefined();
    await stub.check();
    await settle(stub);
    const { messageId } = (await stored(stub, "state")).open[key];
    const posted = world.writes.find((w) => w.ok && w.method === "POST");
    expect(posted.text).toContain("CAPACITY REDUCED: DreamShaper GPU pool");
    expect(posted.text).toContain("1 of 2 registered");
    expect(posted.users.length).toBeGreaterThan(0);

    await gpuHeartbeat("sana", "sana2");
    await checks(stub, 2);
    expect((await stored(stub, "state")).clears[key]).toBe(2);
    await runInDurableObject(stub, async (instance) => {
        const read = vi
            .spyOn(instance.env.GEN_KV, "list")
            .mockRejectedValueOnce(new Error("KV unavailable"));
        await instance.check();
        read.mockRestore();
    });
    expect((await stored(stub, "state")).open[key]).toBeDefined();
    expect((await stored(stub, "state")).clears[key]).toBeUndefined();
    await checks(stub, 2);
    expect((await stored(stub, "state")).open[key]).toBeDefined();
    await stub.check();
    await settle(stub);
    expect((await stored(stub, "state")).open[key]).toBeUndefined();
    const last = edits(messageId).at(-1);
    expect(over(last)).toBe(true);
    expect(last.text).toContain("2 of 2 registered");
});

it.each(["gen", "analytics"])(
    "GPU alerts open and recover independently of %s failures",
    async (source) => {
        const stub = watch();
        vi.stubGlobal("fetch", (input, init) => {
            const url = new URL(
                input instanceof Request ? input.url : String(input),
            );
            if (url.pathname === (source === "gen" ? "/" : "/models/status"))
                return new Response("unavailable", { status: 503 });
            return fake(input, init);
        });
        await env.GEN_KV.delete("image:server:production:flux:flux");
        await checks(stub, 3);
        let { open } = await stored(stub, "state");
        expect(open[source]).toBeDefined();
        expect(open["gpu:flux"]).toBeDefined();
        await gpuHeartbeat("flux", "flux");
        await checks(stub, 3);
        ({ open } = await stored(stub, "state"));
        expect(open[source]).toBeDefined();
        expect(open["gpu:flux"]).toBeUndefined();
        await settle(stub);
    },
);

it("opens a memory card on the first kill Cloudflare reports, keeps it while Cloudflare can't say, turns it red on repeats, and closes it once the window is clean", async () => {
    const stub = watch();
    const KEY = "memory:pollinations-gen-production";
    const card = async () => (await stored(stub, "state")).open?.[KEY];
    const kill = (minute) => ({
        sum: { requests: 1 },
        dimensions: {
            datetimeMinute: `2026-12-11T16:${minute}:00Z`,
            scriptName: "pollinations-gen-production",
            scriptVersion: "0a1b2c3d",
        },
    });
    await stub.check();
    expect(await card()).toBeUndefined();
    expect(world.memoryQuery).toContain('status: "exceededMemory"');
    expect(world.memoryQuery).toContain(
        '["pollinations-gen-production","pollinations-enter-production"]',
    );
    world.memory = [kill("06")];
    await stub.check();
    const { messageId } = await card();
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.color).toBe(0xd85a30);
    expect(post.title).toBe("Gen Worker · Memory limit exceeded");
    expect(post.text).toContain("128 MB limit");
    expect(post.text).toContain("Last failure");
    world.memory = null;
    await stub.check();
    expect((await card()).messageId).toBe(messageId);
    // Two more within 10 minutes: the same card, now red.
    world.memory = [kill("06"), kill("09"), kill("11")];
    await stub.check();
    expect(posts(INFRA)).toHaveLength(1);
    const red = edits(messageId).at(-1);
    expect(red.color).toBe(0xe24b4a);
    expect(red.text).toContain("3 invocations killed in 30 min");
    world.memory = [];
    await stub.check();
    await settle(stub);
    expect(await card()).toBeUndefined();
    expect(edits(messageId).at(-1).color).toBe(GREEN);
    expect(edits(messageId).at(-1).text).toMatch(
        /Recovered · 30 min clear.*Peak · 3 invocations killed.*Last failure/s,
    );
    expect(posts(INFRA)).toHaveLength(1);
});

it("opens its own card for a gen Durable Object killed at the memory limit, by namespace", async () => {
    const stub = watch();
    const NAMESPACE = "8d12def8358d47fdbae9f19b7fceed88";
    world.objectMemory = [
        {
            sum: { requests: 54 },
            dimensions: {
                datetimeMinute: "2026-12-11T17:04:00Z",
                namespaceId: NAMESPACE,
                scriptName: "pollinations-gen-production",
            },
        },
    ];
    await stub.check();
    expect(world.memoryQuery).toContain(
        "durableObjectsInvocationsAdaptiveGroups",
    );
    const { open } = await stored(stub, "state");
    expect(Object.keys(open).filter((k) => k.startsWith("memory:"))).toEqual([
        `memory:${NAMESPACE}`,
    ]);
    const [post] = posts(INFRA);
    expect(post.title).toBe(
        "Gen Worker Durable Object · Memory limit exceeded",
    );
    expect(post.color).toBe(0xe24b4a);
    expect(post.text).toContain("54 invocations killed in 30 min");
    expect(post.text).toContain(NAMESPACE);
});

it("reads at most 5 accounts' holds a run, keeps unchecked card accounts and checks them next", async () => {
    const stub = watch();
    const lockout = async () => (await stored(stub, "state")).open?.lockout;
    const now = Math.floor(Date.now() / 1000);
    const users = ["u1", "u2", "u3", "u4", "u5", "u6", "u7"];
    for (const user of [...users, "new"]) {
        await env.DB.prepare(
            "INSERT INTO user (id, name, email, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
        )
            .bind(user, user, `${user}@test.example`)
            .run();
        if (user === "new") continue;
        for (let i = 0; i < 5; i++)
            await env.DB.prepare(
                "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at) VALUES (?, ?, 'tier', 0.01, ?)",
            )
                .bind(`${user}-${i}`, user, now - 15 * 60)
                .run();
    }
    const ids = async () =>
        (await lockout())?.info.accounts.map((a) => a.user_id).sort() ?? [];
    // Seven refused accounts: five are read. With the card full, each run
    // rereads four card accounts and one waiting account.
    world.refused = users.map((user_id) => ({ user_id, refusals: 3 }));
    await stub.check();
    expect(await ids()).toHaveLength(5);
    await stub.check();
    expect(await ids()).toHaveLength(6);
    await stub.check();
    expect(await ids()).toEqual(users);
    // All holds gone and a new account refused: four card accounts and the
    // new one are read; the other three keep their last reading.
    await env.DB.prepare("DELETE FROM wallet_hold").run();
    world.refused = [{ user_id: "new", refusals: 9 }];
    await stub.check();
    expect(await ids()).toHaveLength(3);
    await stub.check();
    await settle(stub);
    expect(await lockout()).toBeUndefined();
});

it("keeps the lockout card open after a capped run that left a waiting account unread", async () => {
    const stub = watch();
    const lockout = async () => (await stored(stub, "state")).open?.lockout;
    const ids = async () =>
        (await lockout())?.info.accounts.map((a) => a.user_id) ?? [];
    const now = Math.floor(Date.now() / 1000);
    const users = ["w1", "w2", "w3", "w4", "w5", "w6", "w7"];
    for (const user of users) {
        await env.DB.prepare(
            "INSERT INTO user (id, name, email, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
        )
            .bind(user, user, `${user}@test.example`)
            .run();
        if (user === "w5" || user === "w6") continue;
        for (let i = 0; i < 5; i++)
            await env.DB.prepare(
                "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at) VALUES (?, ?, 'tier', 0.01, ?)",
            )
                .bind(`${user}-${i}`, user, now - 15 * 60)
                .run();
    }
    world.refused = users.map((user_id) => ({ user_id, refusals: 3 }));
    // Reads w1-w5: w1-w4 are locked out.
    await stub.check();
    expect((await ids()).sort()).toEqual(["w1", "w2", "w3", "w4"]);
    // w1-w4 recover. Reads w1-w4 and w6, none locked, but w7 is unread.
    await env.DB.prepare(
        "DELETE FROM wallet_hold WHERE user_id IN ('w1', 'w2', 'w3', 'w4')",
    ).run();
    await stub.check();
    expect(await lockout()).toBeDefined();
    // The slot reaches w7.
    await stub.check();
    expect(await ids()).toEqual(["w7"]);
    // With every waiting account read and none locked, the card closes.
    await env.DB.prepare("DELETE FROM wallet_hold").run();
    world.refused = [];
    await stub.check();
    await settle(stub);
    expect(await lockout()).toBeUndefined();
});

it("doesn't reread card accounts that read clear, so two busy accounts can't hold the card open", async () => {
    const stub = watch();
    const lockout = async () => (await stored(stub, "state")).open?.lockout;
    const now = Math.floor(Date.now() / 1000);
    const users = ["x1", "x2", "x3", "x4", "x5", "x6"];
    for (const user of users) {
        await env.DB.prepare(
            "INSERT INTO user (id, name, email, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
        )
            .bind(user, user, `${user}@test.example`)
            .run();
        if (user === "x5" || user === "x6") continue;
        for (let i = 0; i < 5; i++)
            await env.DB.prepare(
                "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at) VALUES (?, ?, 'tier', 0.01, ?)",
            )
                .bind(`${user}-${i}`, user, now - 15 * 60)
                .run();
    }
    world.refused = users.map((user_id) => ({ user_id, refusals: 3 }));
    await stub.check();
    expect(await lockout()).toBeDefined();
    // x1-x4 recover; x5 is left unread, so the card stays.
    await env.DB.prepare("DELETE FROM wallet_hold").run();
    await stub.check();
    expect(await lockout()).toBeDefined();
    // x1-x4 leave the feed; the two busy accounts left are both read.
    world.refused = [
        { user_id: "x5", refusals: 3 },
        { user_id: "x6", refusals: 3 },
    ];
    await stub.check();
    await settle(stub);
    expect(await lockout()).toBeUndefined();
});

it("gives the slot for a new account to each waiting account in turn, however the top 10 change", async () => {
    const stub = watch();
    const card = ["c1", "c2", "c3", "c4"].map((user_id) => ({
        user_id,
        refusals: null,
        holds: 5,
        oldest: 1,
    }));
    // Card accounts still locked out, so no run reports a recovery.
    const now = Math.floor(Date.now() / 1000);
    for (const { user_id } of card) {
        await env.DB.prepare(
            "INSERT INTO user (id, name, email, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
        )
            .bind(user_id, user_id, `${user_id}@test.example`)
            .run();
        for (let i = 0; i < 5; i++)
            await env.DB.prepare(
                "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at) VALUES (?, ?, 'tier', 0.01, ?)",
            )
                .bind(`${user_id}-${i}`, user_id, now - 15 * 60)
                .run();
    }
    const read = [];
    for (let run = 0; run < 6; run++) {
        // "m" stays refused while the ranking and the edge of the top 10
        // change every run.
        world.refused =
            run % 2
                ? [
                      { user_id: "z", refusals: 9 },
                      { user_id: "m", refusals: 6 },
                      { user_id: "n", refusals: 5 },
                  ]
                : [
                      { user_id: "a", refusals: 9 },
                      { user_id: "m", refusals: 5 },
                      { user_id: "n", refusals: 4 },
                  ];
        const { rows } = await stub.lockouts(card);
        expect(rows).toHaveLength(5);
        read.push(rows.find((r) => !r.user_id.startsWith("c")).user_id);
    }
    expect(read).toEqual(["a", "m", "n", "z", "a", "m"]);
    await env.DB.prepare("DELETE FROM wallet_hold").run();
});

it("opens a lockout card for a refused account whose 5 holds are all old, never for a busy one, and closes it once the holds expire", async () => {
    const stub = watch();
    const lockout = async () => (await stored(stub, "state")).open?.lockout;
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
        "INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('stuck', 'stuck', 's@test.example', 1, 1), ('busy', 'busy', 'b@test.example', 1, 1)",
    ).run();
    // Requests still running, one long one among them.
    const hold = (user, i, age) =>
        env.DB.prepare(
            "INSERT INTO wallet_hold (id, user_id, bucket, amount, created_at) VALUES (?, ?, 'tier', 0.01, ?)",
        )
            .bind(`${user}-${i}`, user, now - age)
            .run();
    for (let i = 0; i < 4; i++) await hold("busy", i, 30);
    await hold("busy", 4, 15 * 60);
    world.refused = [
        { user_id: "busy", refusals: 80 },
        { user_id: "stuck", refusals: 12 },
    ];
    await stub.check();
    expect(await lockout()).toBeUndefined();
    // The stranded-hold window starts at 10 minutes.
    for (let i = 0; i < 5; i++) await hold("stuck", i, 10 * 60);
    await stub.check();
    const card = await lockout();
    expect(card.info.accounts.map((a) => a.user_id)).toEqual(["stuck"]);
    const [post] = posts(INFRA);
    expect(post.content).toBe(MAINTAINERS);
    expect(post.color).toBe(0xd85a30);
    expect(post.title).toBe("Paid requests · Concurrency limit");
    expect(post.text).toContain("12 refusals in 30 min");
    world.refused = null;
    await stub.check();
    expect(await lockout()).toBeDefined();
    // The account drops out of the refusal results while its holds still block it.
    world.refused = [];
    await stub.check();
    expect((await lockout()).messageId).toBe(card.messageId);
    expect(edits(card.messageId).at(-1).text).toContain(
        "5 holds aged 10–20 min",
    );
    expect(edits(card.messageId).at(-1).text).toContain("Holds still active");
    expect(edits(card.messageId).at(-1).text).not.toContain("0 refusals");

    // One account reappears in the refusal feed while the original five
    // holds remain open. Its count must survive the other account's null.
    await env.DB.prepare(
        "UPDATE wallet_hold SET created_at = ? WHERE user_id = 'busy'",
    )
        .bind(now - 15 * 60)
        .run();
    world.refused = [{ user_id: "busy", refusals: 44 }];
    await stub.check();
    const mixed = edits(card.messageId).at(-1);
    expect(mixed.text).toContain("At least 44 refusals in 30 min");
    expect(mixed.text).toMatch(/`busy` .*44 refusals/);
    expect(mixed.text).toMatch(/`stuck` .*Refusal count unavailable/);
    expect(mixed.text).not.toContain("56 refusals");
    // At 20 minutes both sets of holds stop counting, even before deletion.
    await env.DB.prepare(
        "UPDATE wallet_hold SET created_at = ? WHERE user_id IN ('stuck', 'busy')",
    )
        .bind(now - 20 * 60)
        .run();
    await stub.check();
    await settle(stub);
    expect(await lockout()).toBeUndefined();
    expect(edits(card.messageId).at(-1).color).toBe(GREEN);

    const recovered = edits(card.messageId).at(-1).text;
    expect(recovered).toMatch(
        /Recovered.*2 accounts affected.*Oldest hold began.*Possible lockout detected.*At least 44 refusals.*Lockout alert cleared/s,
    );
    expect(posts(INFRA)).toHaveLength(1);
});

it("alerts on sustained loss of either feed and recovers them independently", async () => {
    const stub = watch();
    world.memory = null;
    world.refused = null;
    await checks(stub, 2);
    expect(posts(INFRA)).toHaveLength(0);
    await checks(stub, 2);
    expect(posts(INFRA)).toHaveLength(2);
    const { memoryFeed, holdsFeed } = (await stored(stub, "state")).open;
    for (const post of posts(INFRA)) {
        expect(post.content).toBe(MAINTAINERS);
        expect(post.text).toContain("MONITOR BLIND");
    }
    world.memory = [];
    await stub.check();
    expect(edits(memoryFeed.messageId).at(-1).text).toContain(
        "Data access restored",
    );
    expect((await stored(stub, "state")).open.holdsFeed).toBeDefined();
    world.refused = [];
    await stub.check();
    expect(edits(holdsFeed.messageId).at(-1).color).toBe(GREEN);
    expect(posts(INFRA)).toHaveLength(2);
});

it.each([true, false])(
    "pings once during a shared Tinybird outage (lockout pipe recovers with analytics: %s)",
    async (recovers) => {
        const stub = watch();
        world.statusDown = true;
        world.refused = null;
        await checks(stub, 4);
        await settle(stub);
        const { open } = await stored(stub, "state");
        expect(open.analytics).toBeDefined();
        expect(open.holdsFeed).toBeUndefined();
        expect(posts(INFRA)).toHaveLength(1);
        expect(posts(INFRA)[0].content).toBe(MAINTAINERS);
        expect(posts(INFRA)[0].text).toContain("lockout checks");
        world.statusDown = false;
        if (recovers) world.refused = [];
        await stub.check();
        await settle(stub);
        const current = (await stored(stub, "state")).open;
        expect(current.analytics).toBeUndefined();
        if (recovers) {
            expect(current.holdsFeed).toBeUndefined();
            expect(posts(INFRA)).toHaveLength(1);
            return;
        }
        expect(current.holdsFeed).toBeDefined();
        expect(posts(INFRA)).toHaveLength(2);
        expect(posts(INFRA)[1].content).toBe(MAINTAINERS);
        expect(posts(INFRA)[1].text).toContain("MONITOR BLIND: lockout checks");
    },
);

it("Infra Watch groups the same D1 minute, closes on health and keeps unrelated bursts visible", async () => {
    const stub = watch();
    const minute = "2026-12-13 16:20:00";
    world.d1 = [{ minute, overloads: 1, mean_ms: 310 }];
    world.early = [
        {
            minute,
            failures: 118,
            d1_failures: 118,
            top_route: "/v1/models",
            d1_error: "HTTP 503 · D1_ERROR: resource_limit",
            ok: 699,
            error_seconds: 8,
        },
    ];
    await stub.check();
    await settle(stub);
    expect(posted()).toHaveLength(1);
    expect(posted()[0].title).toBe("Database · D1 overload");
    expect(posted()[0].text).toContain("118 failures");
    expect(posted()[0].text).toContain("HTTP 503 · D1_ERROR: resource_limit");
    expect(posted()[0].text).toContain("699 served · 8 seconds with errors");
    expect(posted()[0].text).toContain("D1_OVERLOADED");
    expect(posted()[0].content).toBe(MAINTAINERS);
    world.d1 = null;
    await stub.check();
    expect((await stored(stub, "state")).open.d1).toBeDefined();
    world.d1 = [21, 22, 23].map((m) => ({
        minute: `2026-12-13 16:${m}:00`,
        mean_ms: 50,
        overloads: 0,
    }));
    await checks(stub, 2);
    await settle(stub);
    expect(edits("m1").at(-1).text).toContain("Recovered");
    expect(edits("m1").at(-1).text).toContain("118 failures");
    expect(posted()).toHaveLength(1);
    world.early.push({
        minute: "2026-12-13 16:25:00",
        failures: 32,
        r2_failures: 32,
        d1_failures: 0,
    });
    await stub.check();
    expect(posted()).toHaveLength(2);
    expect(posted()[1].title).toBe("Storage · R2 write failures");
});

it("compact model recovery keeps the sequence of observed failure rates in the same post", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    world.rows = BAD;
    for (const [i, n] of [60, 20, 30, 0].entries()) {
        time.mockReturnValue(start + i * 5 * MINUTE);
        await healthyGpuPools();
        world.modelSample = [sample(n, n ? 1 : 0, 1), routeSample(n)];
        await stub.check();
    }
    expect(posted()).toHaveLength(1);
    const card = edits("m1").at(-1);
    expect(card.color).toBe(GREEN);
    expect(card.text).toMatch(
        /110\/400 requests failed.*60%.*Worst.*20%.*Improving.*30%.*Worsening.*0%.*Recovered/s,
    );
    expect(card.text).not.toContain("No attempts");
});

it("Infra Watch preserves the first model measurement when the recent history fills up", async () => {
    const stub = watch();
    const { start, time } = await incidentClock();
    world.rows = BAD;
    for (let i = 0; i < 15; i++) {
        time.mockReturnValue(start + i * 5 * MINUTE);
        await healthyGpuPools();
        const n = i === 0 ? 99 : i === 14 ? 0 : 20;
        world.modelSample = [sample(n, n ? 1 : 0, 1), routeSample(n)];
        await stub.check();
    }
    const card = edits("m1").at(-1);
    expect(card.text).toMatch(
        /99%.*Worst.*samples omitted.*20%.*0%.*Recovered/s,
    );
    expect(card.text).not.toContain("requests failed");
    expect(card.text.length).toBeLessThan(4096);
});

it("Infra Watch reuses a burst message when D1 telemetry is late and separates simultaneous storage errors", async () => {
    const stub = watch();
    const minute = "2026-12-13 16:20:00";
    world.early = [{ minute, failures: 100, d1_failures: 100 }];
    await stub.check();
    expect(posted()[0].title).toBe("Database · D1 request failures");
    world.d1 = [{ minute, overloads: 1, mean_ms: 300 }];
    await stub.check();
    expect(posted()).toHaveLength(1);
    expect(edits("m1").at(-1).title).toBe("Database · D1 overload");
    world.early = [
        {
            minute,
            failures: 140,
            d1_failures: 110,
            r2_failures: 30,
            d1_error: "HTTP 503 · D1_ERROR: overloaded",
            r2_error: "HTTP 500 · put: R2 error (10043)",
        },
    ];
    await stub.check();
    expect(edits("m1").at(-1).text).toContain("110 failures");
    expect(posted()).toHaveLength(2);
    expect(posted()[1].title).toBe("Storage · R2 write failures");
    expect(posted()[1].text).toContain("30 failures");
    expect(posted()[1].text).toContain("put: R2 error (10043)");
    expect(posted()[1].text).not.toContain("D1_ERROR");
    expect(edits("m1").at(-1).text).toContain("D1_ERROR: overloaded");
    expect(edits("m1").at(-1).text).not.toContain("R2 error");
});

it("retries a grouped D1 alert without a receipt and retries its recovery edit", async () => {
    const stub = watch();
    const minute = "2026-12-13 16:20:00";
    world.d1 = [{ minute, overloads: 1, mean_ms: 300 }];
    world.early = [{ minute, failures: 100, d1_failures: 100 }];
    world.failStatus = 400;
    world.fails = () => true;
    expect((await stub.check()).failed).toBe(1);
    expect((await stored(stub, "state")).coveredD1).toEqual([]);
    world.fails = () => false;
    await stub.check();
    expect((await stored(stub, "state")).open.d1.messageId).toBe("m1");
    world.d1 = [21, 22, 23].map((m) => ({
        minute: `2026-12-13 16:${m}:00`,
        mean_ms: 50,
        overloads: 0,
    }));
    world.fails = (w) => w.method === "PATCH";
    expect((await stub.check()).failed).toBe(1);
    world.fails = () => false;
    await stub.check();
    expect(edits("m1").at(-1).color).toBe(GREEN);
    expect(edits("m1").at(-1).text).toContain("100 failures");
    expect(world.posts).toBe(1);
});

it("promotes a quiet burst in place and retries only the D1 mention after Discord refuses it", async () => {
    const stub = watch();
    const minute = "2026-12-13 16:20:00";
    world.early = [{ minute, failures: 30, ok: 1000, d1_failures: 28 }];
    await stub.check();
    expect(posted()[0].users).toEqual([]);
    const original = (await stored(stub, "state")).open.early;
    world.d1 = [{ minute, overloads: 1, mean_ms: 300 }];
    world.failStatus = 400;
    world.fails = (w) => w.method === "POST";
    expect((await stub.check()).failed).toBe(1);
    expect(edits("m1").at(-1).title).toBe("Database · D1 overload");
    world.fails = () => false;
    await evictDurableObject(stub);
    await checks(stub, 2);
    const { open } = await stored(stub, "state");
    expect(open.early).toBeUndefined();
    expect(open.d1.messageId).toBe(original.messageId);
    expect(open.d1.openedAt).toBe(original.openedAt);
    expect(posted()).toHaveLength(2);
    const notice = posted()[1];
    expect(notice.content).toContain(MAINTAINERS);
    expect(notice.content).toContain("D1 pressure confirmed");
    expect(notice.content).toContain("/c1/m1>");
    expect(notice.text).toBe("");
    expect(
        edits("m1").every(
            (w) => !w.text.includes("Recovered") && !w.users.length,
        ),
    ).toBe(true);
});

it("keeps each failed route's diagnostic with its own window after recovery", async () => {
    const stub = watch();
    const { start, time: clock } = await incidentClock();
    world.rows = BAD;
    world.modelSample = [
        sample(2, 1),
        {
            ...routeSample(10),
            last_error: "HTTP 502 BAD_GATEWAY · upstream 429 · rate_limited",
            excluded: 4,
        },
        {
            ...routeSample(2),
            id: "b/model",
            provider: "aws",
            fallback: 1,
            attempts: 10,
            last_error: "HTTP 504 GATEWAY_TIMEOUT · timeout",
        },
    ];
    await stub.check();
    clock.mockReturnValue(start + 5 * MINUTE);
    await healthyGpuPools();
    world.modelSample = [
        sample(0, 0, 1),
        {
            ...routeSample(4),
            last_error: "HTTP 503 SERVICE_UNAVAILABLE · overloaded",
        },
        {
            ...routeSample(0),
            id: "b/model",
            provider: "aws",
            fallback: 1,
            attempts: 4,
        },
    ];
    await stub.check();
    clock.mockReturnValue(start + 10 * MINUTE);
    await healthyGpuPools();
    world.modelSample = [sample(0, 0, 1), routeSample(0)];
    await stub.check();
    const card = edits("m1").at(-1);
    expect(card.text).toMatch(
        /🔴 .*1\/8 accounts.*Primary .*502 BAD_GATEWAY · upstream 429 · rate_limited.*4 excluded.*Fallback 1 .*504 GATEWAY_TIMEOUT · timeout/s,
    );
    expect(card.text).toMatch(
        /🟡 .*Primary .*503 SERVICE_UNAVAILABLE · overloaded.*Fallback 1 .*4\/4 succeeded.*🟢 [^\n]*Recovered in 10 min$/s,
    );
    expect(card.text.match(/HTTP/g)).toHaveLength(3);
    expect(posted()).toHaveLength(1);
});

const auditDb = "fc771b05-4e24-48bf-980c-d09f21279bd1";
const ciIds = ["a", "b", "c"].map((x) => x.repeat(32));
const accountToken = {
    type: "account",
    context: "api_token",
    token_id: ciIds[0],
};
function auditEvent(id, actor = accountToken, operation = "query") {
    return {
        id,
        actor,
        resource: { id: auditDb },
        action: { time: new Date().toISOString(), result: "success" },
        raw: {
            uri: `/accounts/test/d1/database/${auditDb}/${operation}`,
            user_agent: "wrangler/4 private",
        },
    };
}

// Advance the polling interval without changing clocks for the other checks.
async function auditCheck(stub, ids = ciIds.join(",")) {
    await runInDurableObject(stub, async (instance, state) => {
        instance.env = {
            ...instance.env,
            CLOUDFLARE_AUDIT_TOKEN: "audit-only",
            D1_AUDIT_TOKEN_IDS: ids,
        };
        const saved = await state.storage.get("d1-audit");
        if (saved)
            await state.storage.put("d1-audit", { ...saved, attempt: 1 });
    });
    await stub.check();
}

it("checks only audit logs, pages past CI, and reports new direct D1 access once across restarts", async () => {
    const stub = watch();
    await enableLogging(stub);
    const oauth = auditEvent("oauth", {
        context: "oauth",
        type: "user",
        token_id: ciIds[0],
        email: "private",
    });
    const first = [
        auditEvent("migration"),
        auditEvent("fraud", {
            type: "account",
            context: "api_token",
            token: { id: ciIds[1] },
        }),
        auditEvent("sync", { ...accountToken, token_id: ciIds[2] }, "raw"),
        { ...oauth, resource: { id: "staging" } },
        {
            ...auditEvent("metadata", {}, "info"),
            action: { description: "Get D1 Query Insights" },
        },
    ];
    const second = [
        oauth,
        oauth,
        auditEvent("personal", { ...accountToken, type: "user" }, "raw"),
        auditEvent("unknown", {
            ...accountToken,
            token_id: "unknown",
            token_name: "private",
        }),
        auditEvent("export", accountToken, "export"),
    ];
    const requests = [];
    world.audit = (url, init) => {
        requests.push([
            url.searchParams.get("resource_id"),
            url.searchParams.get("cursor"),
            init.headers.authorization,
            init.method ?? "GET",
        ]);
        return Response.json(
            url.searchParams.has("cursor")
                ? { success: true, result: second }
                : {
                      success: true,
                      result: first,
                      result_info: { cursor: "next+" },
                  },
        );
    };
    await stub.check();
    expect(requests).toHaveLength(0);
    await auditCheck(stub);
    await stub.check();
    expect(requests).toEqual([
        [auditDb, null, "Bearer audit-only", "GET"],
        [auditDb, "next+", "Bearer audit-only", "GET"],
    ]);
    const alerts = () =>
        world.writes.filter(
            (w) => w.title === "Unexpected production D1 access",
        );
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].text).toContain("4 new");
    expect(JSON.parse(world.appends[0].init.body)).toEqual({
        timestamp: expect.any(Number),
        incident_id: expect.any(String),
        event: "alert",
        kind: "D1_ACCESS",
        severity: "critical",
        audit_events: 4,
    });
    expect(alerts()[0].text).toContain("Wrangler · oauth");
    expect(alerts()[0].users).toHaveLength(2);
    expect(JSON.stringify(alerts())).not.toMatch(/private|audit-only|aaaaaaaa/);
    await evictDurableObject(stub);
    await auditCheck(stub);
    expect(alerts()).toHaveLength(1);
    const late = auditEvent("late", { context: "dash" });
    late.action.time = new Date(Date.now() - 10 * MINUTE).toISOString();
    late.action.result = "failure";
    second.push(late);
    await auditCheck(stub);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1].text).toContain("dash · failure");
});

it("alerts on D1 deletion and settings changes even from approved jobs", async () => {
    const stub = watch();
    const change = (method, db = auditDb, suffix = "") => ({
        ...auditEvent(`${db}-${method}`),
        resource: { id: db },
        raw: { method, uri: `/accounts/test/d1/database/${db}${suffix}` },
    });
    const failed = auditEvent("failed");
    delete failed.raw;
    failed.action.description = "Delete D1 Database";
    failed.action.result = "failure";
    world.audit = () =>
        Response.json({
            success: true,
            result: [
                change("GET"),
                change("DELETE", "staging"),
                change("DELETE"),
                change("PUT", auditDb, "/?private"),
                change("PATCH"),
                failed,
            ],
        });
    await auditCheck(stub);
    const alert = world.writes.find(
        (w) => w.title === "Unexpected production D1 access",
    );
    expect(alert.text).toContain("4 new audit events");
    expect(alert.text).toContain("delete · Cloudflare · api_token · failure");
    expect(alert.text).toContain("delete · Cloudflare · api_token · success");
    expect(alert.text.match(/settings ·/g)).toHaveLength(2);
    expect(alert.text).not.toContain("private");
});

it("allows one replacement account token during rotation and flags the retired one", async () => {
    const stub = watch();
    const next = "d".repeat(32);
    world.audit = () =>
        Response.json({
            success: true,
            result: [
                auditEvent("old"),
                auditEvent("new", { ...accountToken, token_id: next }),
            ],
        });
    await auditCheck(stub, [...ciIds, next].join(","));
    expect((await stored(stub, "d1-audit")).seen).toEqual([]);
    await auditCheck(stub, [...ciIds.slice(1), next].join(","));
    expect((await stored(stub, "d1-audit")).seen).toEqual(["old"]);
});

it("keeps the previous audit window until Cloudflare and Discord both succeed", async () => {
    const stub = watch();
    world.audit = () => Response.json({ success: true, result: [] });
    await auditCheck(stub);
    const through = (await stored(stub, "d1-audit")).through;
    world.audit = () => new Response("private", { status: 403 });
    for (let i = 0; i < 4; i++) await auditCheck(stub);
    expect(
        world.writes.filter(
            (w) => w.title === "Production D1 audit unavailable",
        ),
    ).toHaveLength(1);
    expect(await stored(stub, "checkedAt")).toBeDefined();
    world.audit = () =>
        Response.json({ success: true, result: [auditEvent("unknown", {})] });
    world.fails = () => true;
    world.failStatus = 400;
    await auditCheck(stub);
    expect((await stored(stub, "d1-audit")).through).toBe(through);
    world.fails = () => false;
    await auditCheck(stub);
    expect(
        world.writes
            .filter((w) => w.title === "Unexpected production D1 access")
            .map((w) => w.ok),
    ).toEqual([false, true]);
    expect((await stored(stub, "d1-audit")).seen).toEqual(["unknown"]);
});

it("rejects duplicate, invalid or excess rotation IDs before reading audit logs", async () => {
    const stub = watch();
    let reads = 0;
    world.audit = () => {
        reads++;
        return Response.json({ success: true, result: [] });
    };
    await auditCheck(stub, [...ciIds, ciIds[0]].join(","));
    await auditCheck(stub, [...ciIds, "invalid"].join(","));
    await auditCheck(
        stub,
        [...ciIds, "d".repeat(32), "e".repeat(32)].join(","),
    );
    expect(reads).toBe(0);
    expect((await stored(stub, "d1-audit")).failures).toBe(3);
});

it("reports incomplete audit coverage without acknowledging a partial page", async () => {
    const stub = watch();
    let reads = 0;
    world.audit = () => {
        reads++;
        return Response.json({
            success: true,
            result: [auditEvent("unknown", {})],
            result_info: { cursor: "stuck" },
        });
    };
    await auditCheck(stub, ciIds[0]);
    expect(reads).toBe(0);
    await auditCheck(stub);
    expect(reads).toBe(2);
    world.audit = () => Response.json({ success: false, result: [] });
    await auditCheck(stub);
    expect(
        world.writes.filter((w) => w.title?.includes("D1")).map((w) => w.title),
    ).toEqual(["Production D1 audit unavailable"]);
    expect((await stored(stub, "d1-audit")).seen).toBeUndefined();
});
