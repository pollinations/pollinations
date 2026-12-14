// Plain alert rules over public `/models/status` data, and the incident
// cards they drive. No AI, no secrets.

import { releaseDomainSql } from "./quest-restrictions.js";

// Analytics for the newest minute lag, so an outage or drop must hold for
// this many consecutive checks before it opens, and a status change on an
// open incident must hold as long before it counts.
export const CONFIRM_CHECKS = 3;
const MIN_REQUESTS = 10;
const MIN_SUCCESS = 0.9;
// DEGRADED also needs this many failed requests: 2 failures out of 13 is
// under 90% but not worth an alert.
const MIN_FAILURES = 5;
// A primary route below this, while callers stay above MIN_SUCCESS thanks
// to a fallback, is "primary weak": left to the daily post, no card.
const PRIMARY_MIN_SUCCESS = 0.8;
const PLATFORM_MIN_BASELINE = 1000;

// Final user-visible outcome per model: the rollup rows.
function modelHealth(rows) {
    const health = {};
    for (const row of rows) {
        if (!row.is_rollup) continue;
        const nonClient = row.total_requests - row.errors_4xx;
        health[row.model] = {
            nonClient,
            ok: row.status_2xx,
            success: nonClient > 0 ? row.status_2xx / nonClient : 1,
        };
    }
    return health;
}

// Gen records this provider when one of our own steps failed before any
// provider was called. Those failures are ours, never the primary's.
export const NO_PROVIDER = "pollinations";

// Each model's backend routes (attempts per provider), primaries first.
function modelRoutes(rows) {
    const routes = {};
    for (const row of rows) {
        if (row.is_rollup) continue;
        routes[row.model] ??= [];
        routes[row.model].push({
            provider: row.provider,
            fallback: Boolean(row.fallback_used),
            ok: row.status_2xx,
            // A 503 retried on another backend is a spill, such as a full
            // GPU queue handing the request to a fallback, not a failure.
            attempts:
                row.total_requests - row.errors_4xx - (row.retried_503s ?? 0),
        });
    }
    for (const list of Object.values(routes))
        list.sort((a, b) => a.fallback - b.fallback || b.attempts - a.attempts);
    return routes;
}

const primaryOf = (routes = []) => {
    const primaries = routes.filter(
        (r) => !r.fallback && r.provider !== NO_PROVIDER,
    );
    const ok = primaries.reduce((sum, r) => sum + r.ok, 0);
    const attempts = primaries.reduce((sum, r) => sum + r.attempts, 0);
    return { attempts, success: attempts > 0 ? ok / attempts : 1 };
};

export function modelCondition(info) {
    if (info.nonClient < MIN_REQUESTS) return null;
    if (info.success < MIN_SUCCESS)
        return info.nonClient - info.ok >= MIN_FAILURES
            ? { ...info, kind: "DEGRADED" }
            : null;
    const primary = primaryOf(info.routes);
    if (
        primary.attempts >= MIN_REQUESTS &&
        primary.success < PRIMARY_MIN_SUCCESS
    )
        return { ...info, kind: "PRIMARY_WEAK" };
    return null;
}

// One post a day for the day before, from one read of its requests: the
// models whose callers got errors, then those a fallback rescued. A 4xx
// from a fallback answers a request its primary already failed, so it
// counts as an error the caller saw, not the caller's mistake. Rescues
// come from Gen's `fallback_rescues`: a fallback that failed too saved
// nothing. A 503 spill handed to a fallback is capacity, not a failing
// primary, so primary spills are taken off. Primary-weak models get no card
// of their own; live outages still do. A model is listed with
// DAILY_MIN_COUNT requests that are 100 or more, or 1% of its requests;
// most first.
const DAILY_MIN_COUNT = 10;
const DAILY_MAX_ROWS = 8;
const DAILY_NAME = 24;
const listed = (count, total) =>
    count >= DAILY_MIN_COUNT && (count >= 100 || count >= total / 100);
// A long name loses its provider prefix first, so the model stays readable.
function shortName(model) {
    const name =
        model.length > DAILY_NAME ? model.slice(model.indexOf("/") + 1) : model;
    return name.length > DAILY_NAME
        ? `${name.slice(0, DAILY_NAME - 1)}…`
        : name;
}
function dailyRows(heading, column, models) {
    if (!models.length) return [];
    const shown = models
        .sort((a, b) => b.count - a.count)
        .slice(0, DAILY_MAX_ROWS);
    return [
        `${heading.padEnd(DAILY_NAME)}${column.padStart(8)}`,
        ...shown.map(
            ({ model, count, total }) =>
                `${shortName(model).padEnd(DAILY_NAME)}${count.toLocaleString("en-US").padStart(8)}${`${Math.round((100 * count) / total)}%`.padStart(5)}`,
        ),
        ...(models.length > shown.length
            ? [`+${models.length - shown.length} more`]
            : []),
    ];
}
export function dailyDigest(rows, official, day) {
    const users = [];
    const rescued = [];
    for (const r of rows) {
        if (!r.is_rollup || !official.has(r.model)) continue;
        const routes = rows.filter((x) => x.model === r.model && !x.is_rollup);
        const sum = (list, field) =>
            list.reduce((n, x) => n + (x[field] ?? 0), 0);
        const fallback4xx =
            sum(
                routes.filter((x) => x.fallback_used),
                "errors_4xx",
            ) -
            sum(
                routes.filter((x) => x.fallback_used),
                "errors_402",
            );
        const total = r.total_requests - r.errors_4xx + fallback4xx;
        const failed = total - r.status_2xx;
        if (listed(failed, total)) {
            users.push({ model: r.model, count: failed, total });
            continue;
        }
        const spills = sum(
            routes.filter((x) => !x.fallback_used),
            "retried_503s",
        );
        const saved = Math.max(0, (r.fallback_rescues ?? 0) - spills);
        if (listed(saved, total))
            rescued.push({ model: r.model, count: saved, total });
    }
    if (!users.length && !rescued.length) return null;
    const color = users.length ? RED : AMBER;
    const date = new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
    });
    const lines = [
        ...dailyRows("USERS GOT ERRORS", "failed", users),
        ...(users.length && rescued.length ? [""] : []),
        ...dailyRows("FALLBACK SAVED IT", "saved", rescued),
    ];
    return {
        text: panel(
            `DAILY · ${date}`,
            lines.map((line) => [line, ""]),
            color,
        ),
        color,
    };
}

const totalRequests = (rows) =>
    rows
        .filter((row) => row.is_rollup)
        .reduce((sum, row) => sum + row.total_requests, 0);

// Returns the conditions true right now, keyed by alert key.
// `gen` = gen's own liveness; `analytics` = /models/status (Tinybird) reads.
export function conditions({
    recent,
    last10,
    last60,
    official,
    hosts = { public: true, upstream: true },
    analyticsDown,
    signups = [],
}) {
    // Same gen Worker behind two custom domains: gen.pollinations.ai (public)
    // and gen.myceli.ai (Myceli upstream). Which one fails tells where.
    if (!hosts.public && !hosts.upstream) return { gen: { kind: "GEN_DOWN" } };
    const found = {};
    if (!hosts.public) found.public = { kind: "PUBLIC_DOWN" };
    if (!hosts.upstream) found.upstream = { kind: "UPSTREAM_DOWN" };
    if (analyticsDown) {
        found.analytics = { kind: "ANALYTICS_DOWN" };
        return found;
    }
    const routes = modelRoutes(recent);
    for (const [model, h] of Object.entries(modelHealth(recent))) {
        if (!official.has(model)) continue;
        const issue = modelCondition({
            model,
            ...h,
            routes: routes[model] ?? [],
        });
        if (issue) found[`model:${model}`] = issue;
    }
    const now10 = totalRequests(last10);
    const baseline10 = (totalRequests(last60) - now10) / 5;
    if (baseline10 >= PLATFORM_MIN_BASELINE && now10 < baseline10 / 2) {
        found.platform = { kind: "PLATFORM_DROP", now10, baseline10 };
    }
    // Private email domains with bulk onboarding sign-ups, from Enter: open
    // while over the limit in the last 24 hours.
    for (const signup of signups)
        found[`signup:${signup.domain}`] = { kind: "SIGNUP_BURST", ...signup };
    return found;
}

// Expected production registry pools; DreamShaper retains the "sana" key.
// Klein uses a separate VPC backend and never registers here.
export const GPU_POOLS = {
    flux: { name: "Flux", expected: 1 },
    zimage: { name: "Z-Image", expected: 1 },
    sana: { name: "DreamShaper", expected: 2 },
};
const GPU_RECOVER_CHECKS = 3;
export function gpuPoolsMissing(pools) {
    const found = {};
    for (const [pool, { expected }] of Object.entries(GPU_POOLS)) {
        const active = pools[pool].length;
        if (active < expected)
            found[`gpu:${pool}`] = {
                kind: "GPU_MISSING",
                pool,
                active,
                expected,
            };
    }
    return found;
}

// The community cycle (community.js) runs every half hour. It is down after
// COMMUNITY_FAILURES failed cycles in a row, about 90 minutes, with the last
// error (a refused probe key, a rejected Discord post) saying why; or while
// one is still `running` after COMMUNITY_STUCK_MS, far past any cycle's
// probes and their timeouts. A pause in infra-watch fails nothing: the
// heartbeat tells that.
export const COMMUNITY_FAILURES = 3;
export const COMMUNITY_STUCK_MS = 3 * 60 * 60 * 1000;
export function communityDown(community, now, running) {
    const stuck = running && now - (community?.at ?? now) >= COMMUNITY_STUCK_MS;
    if (!stuck && (community?.failures ?? 0) < COMMUNITY_FAILURES) return {};
    return {
        community: {
            kind: "COMMUNITY_DOWN",
            error: stuck
                ? "a cycle has run for 3+ hours"
                : (community.error ?? null),
        },
    };
}

// A legacy bridge is down when its last full UTC hour fell below half the
// median of the same hour on the previous 7 days, in requests or success,
// with a median of at least 10 requests (the pipe's `degraded`). Once down,
// it is judged against the medians it started with, so a long outage never
// becomes its own baseline.
export function legacyDown(rows, open = {}) {
    const found = {};
    for (const row of rows) {
        const key = `legacy:${row.bridge}`;
        const start = open[key]?.start;
        const info = { kind: "LEGACY_DOWN", ...row };
        if (!start) {
            if (row.degraded) found[key] = info;
            continue;
        }
        const { median_requests, median_success } = start;
        if (
            row.last_hour_requests < median_requests / 2 ||
            row.last_hour_success < median_success / 2
        )
            found[key] = { ...info, median_requests, median_success };
    }
    // An open bridge whose row is gone had no traffic in the whole window:
    // still down until a reading shows it back.
    for (const [key, incident] of Object.entries(open))
        if (
            key.startsWith("legacy:") &&
            !rows.some((r) => key === `legacy:${r.bridge}`)
        )
            found[key] = incident.info;
    return found;
}

// Payments in trouble, the infra_watch_payments rows: a Stripe webhook or
// checkout 5xx in the last 15 minutes, or a pack or auto top-up paid 15
// minutes to 24 hours ago with no balance credit recorded. Each is a paying customer
// and there are none in a normal month, so the first row opens the card.
export function paymentsFailing(rows) {
    return rows.length ? { payments: { kind: "PAYMENTS_FAILING", rows } } : {};
}

// Sign-in is failing when, of at least SIGN_IN_MIN_RETURNS people sent back
// by GitHub or Google in the last 30 minutes, under SIGN_IN_MIN_SHARE got a
// session; normally about 96% do, and 80% at the worst half hour of a week.
// `rows` is the single infra_watch_sign_in row. It holds for CONFIRM_CHECKS
// checks before opening.
const SIGN_IN_MIN_RETURNS = 10;
const SIGN_IN_MIN_SHARE = 0.6;
export function signInFailing([{ returned, completed } = {}]) {
    if (
        !(returned >= SIGN_IN_MIN_RETURNS) ||
        completed >= SIGN_IN_MIN_SHARE * returned
    )
        return {};
    return { signin: { kind: "SIGN_IN_FAILING", returned, completed } };
}

// Errors without a model label and D1 failures trigger while any minute of the
// last 30 had at least this many; quiet minutes have 0 to 6. They come in
// bursts of seconds, and per-model health never sees them: the first bad
// minute opens the card, and the 30-minute window keeps that one card open
// across bursts. `minutes` are the infra_watch_early_errors rows.
export const EARLY_MIN_FAILURES = 25;
// The card is red and pings once the bursts are sustained (this many bad
// minutes in the window) or the worst minute lost this share of its
// requests; a lone small burst is orange and pings nobody. Of the last
// week's two episodes, 23 Nov 00:48 was one minute at 5% and 13:02 to 13:20
// nine minutes peaking at 41%.
const SEVERE_BURSTS = 3;
const SEVERE_SHARE = 0.1;
// Failed requests as a share of failed plus served ones; all of them while
// the served count is missing.
const share = (failures, ok) => failures / (failures + (ok ?? 0));
const minuteMs = (minute) => Date.parse(`${minute.replace(" ", "T")}Z`);
const total = (rows, field) =>
    rows.reduce((sum, m) => sum + (m[field] ?? 0), 0);
export function earlyErrors(minutes) {
    const bursts = minutes.filter((m) => m.failures >= EARLY_MIN_FAILURES);
    if (!bursts.length) return {};
    const worst = bursts.reduce((a, b) => (b.failures > a.failures ? b : a));
    return {
        early: {
            kind: "EARLY_ERRORS",
            severe:
                bursts.length >= SEVERE_BURSTS ||
                share(worst.failures, worst.ok) >= SEVERE_SHARE,
            worst: worst.failures,
            worstOk: worst.ok ?? null,
            worstSeconds: worst.error_seconds ?? null,
            route: worst.top_route,
            bursts: bursts.length,
            minutes: bursts.map((m) => m.minute.slice(13, 16)),
            failures: total(minutes, "failures"),
            ok: minutes[0].window_ok ?? 0,
            d1: total(minutes, "d1_failures"),
            r2: total(minutes, "r2_failures"),
            firstAt: minuteMs(bursts[0].minute),
            lastAt: minuteMs(bursts.at(-1).minute),
        },
    };
}

// A 250 ms minute-wide mean held for two consecutive minutes in the Dec 2, Dec 3
// and Dec 4 morning incidents. The later device-code flood triggered overload
// errors. The highest mean in the 330 quiet minutes on Dec 4 was 148 ms.
// Explicit D1 overloads count on the first observation. Three completed minutes
// allow a check to see a pair after delayed telemetry arrives.
export const D1_SLOW_MS = 250;
export function d1Health(minutes) {
    if (!minutes) return null;
    const overloads = total(minutes, "overloads");
    const slow = minutes.some(
        (row, i) =>
            i > 0 &&
            row.mean_ms >= D1_SLOW_MS &&
            minutes[i - 1].mean_ms >= D1_SLOW_MS &&
            minuteMs(row.minute) - minuteMs(minutes[i - 1].minute) === 60_000,
    );
    if (overloads || slow)
        return { d1: { kind: "D1_PRESSURE", overloads, slow } };
    // Missing telemetry cannot establish recovery.
    return minutes.length === 3 ? {} : null;
}

// Workers watched for memory kills, by Cloudflare script name.
export const MEMORY_WORKERS = {
    "pollinations-gen-production": "gen Worker",
    "pollinations-enter-production": "Enter Worker",
};
// A Worker killed at its 128 MB isolate limit never sends its Tinybird event,
// so kills are read from Cloudflare's invocation analytics: `rows` are
// { at, worker, version, kills } per minute over the last 30 minutes. The
// first kill opens the Worker's card; it is red once MEMORY_SEVERE_KILLS fall
// within MEMORY_SEVERE_MS.
const MEMORY_SEVERE_KILLS = 3;
const MEMORY_SEVERE_MS = 10 * 60 * 1000;
export function memoryKills(rows) {
    const found = {};
    for (const worker of new Set(rows.map((r) => r.worker))) {
        const own = rows.filter((r) => r.worker === worker);
        const from = (start) =>
            own.filter((r) => r.at >= start && r.at - start < MEMORY_SEVERE_MS);
        found[`memory:${worker}`] = {
            kind: "MEMORY_EXCEEDED",
            worker,
            kills: total(own, "kills"),
            severe: own.some(
                (r) => total(from(r.at), "kills") >= MEMORY_SEVERE_KILLS,
            ),
            versions: [...new Set(own.map((r) => r.version).filter(Boolean))],
            lastAt: Math.max(...own.map((r) => r.at)),
        };
    }
    return found;
}

// An account that never bought a pack runs HOLD_LIMIT paid requests at once,
// each holding a wallet_hold row until it ends
// (shared/billing/wallet-holds.ts). A killed Worker leaves its rows behind,
// and they count for an hour: the account is refused every paid request.
// `rows` are the accounts refused at that limit in the last 30 minutes, each
// with its `holds` older than STRANDED_HOLD_SECONDS. Of 6.3 million billed
// requests in the week to 11 Dec 2026, 35 ran longer than 15 minutes, so
// HOLD_LIMIT holds that old are not requests still running. Red at
// LOCKOUT_SEVERE_ACCOUNTS accounts at once: the platform, not one account.
export const HOLD_LIMIT = 5;
export const STRANDED_HOLD_SECONDS = 15 * 60;
const LOCKOUT_SEVERE_ACCOUNTS = 3;
export function lockedOut(rows) {
    const accounts = rows.filter((r) => r.holds >= HOLD_LIMIT);
    if (!accounts.length) return {};
    return {
        lockout: {
            kind: "LOCKOUT",
            accounts,
            severe: accounts.length >= LOCKOUT_SEVERE_ACCOUNTS,
        },
    };
}

// Background jobs and analytics feeds, each stale while its newest data is
// older than `maxSeconds`. A row per job: `name` titles its card, `ping`
// says whether its opening card pings, `effect` what goes wrong meanwhile.
// Every alert reads error_event or product_event, so those ping; the D1 copy
// runs every 4 hours and a GitHub cron start can slip by almost 2, so it
// waits 6 hours and only posts.
export const STALE_JOBS = {
    error_event: {
        name: "error feed (error_event)",
        maxSeconds: 15 * 60,
        ping: true,
        effect: "error alerts are blind",
    },
    product_event: {
        name: "Enter feed (product_event)",
        maxSeconds: 15 * 60,
        ping: true,
        effect: "sign-in, payment data missing",
    },
    d1_copy: {
        name: "D1 to Tinybird copy",
        maxSeconds: 6 * 60 * 60,
        ping: false,
        effect: "KPIs and abuse data stale",
    },
    // gen's crons, by the heartbeat each writes after a run (GEN_HEARTBEATS).
    "community-catalog": {
        name: "community model catalog refresh",
        maxSeconds: 5 * 60,
        ping: true,
        effect: "community model changes not served",
    },
    "sandbox-keeper": {
        name: "sandbox keeper",
        maxSeconds: 15 * 60,
        ping: true,
        effect: "kept sandboxes end, expired Azure ones run on",
    },
};
// The STALE_JOBS rows gen reports by heartbeat instead of Tinybird.
export const GEN_HEARTBEATS = ["community-catalog", "sandbox-keeper"];
// `rows` are { source, age_seconds }, from infra_watch_freshness; a source
// missing from STALE_JOBS is ignored.
export function jobsStale(rows) {
    const found = {};
    for (const { source, age_seconds } of rows) {
        const job = STALE_JOBS[source];
        if (job && age_seconds > job.maxSeconds)
            found[`stale:${source}`] = {
                kind: "JOB_STALE",
                job: source,
                ageSeconds: age_seconds,
            };
    }
    return found;
}

const CONFIRMED = new Set([
    "gen",
    "public",
    "upstream",
    "enter",
    "analytics",
    "platform",
    "signin",
    "memoryFeed",
    "holdsFeed",
]);
const HOSTS = { gen: true, public: true, upstream: true, enter: true };
// A model incident's model, from its key; null for any other incident.
export const modelOf = (key) =>
    key.startsWith("model:") ? key.slice(6) : null;

// One incident per key: a model (`model:<id>`), or gen, a hostname, the
// status data or the platform. It opens once confirmed, updates on every
// check that still finds it, and closes once clean; a closed incident is
// never touched again. Returns what happened to each, and the next state.
export function step(state, found, now) {
    // Enter and GPU registry checks are independent of gen and analytics.
    // With analytics down, hostname checks can still be judged too.
    const open = { ...(state.open ?? {}) };
    const streaks = {};
    const clears = {};
    const actions = [];

    for (const [key, info] of Object.entries(found)) {
        const streak = (state.streaks?.[key] ?? 0) + 1;
        streaks[key] = streak;
        const incident = open[key];
        if (!incident) {
            const confirm =
                CONFIRMED.has(key) ||
                key.startsWith("stale:") ||
                key.startsWith("gpu:");
            if (streak < (confirm ? CONFIRM_CHECKS : 1)) continue;
            // Keep counting a failed pipe while the analytics alert covers
            // it. If only the pipe stays down, alert on the next check.
            if (
                key === "holdsFeed" &&
                found.analytics?.lockoutsPaused &&
                (state.open?.analytics ||
                    (state.streaks?.analytics ?? 0) + 1 >= CONFIRM_CHECKS)
            )
                continue;
            open[key] = {
                kind: info.kind,
                openedAt: now,
                start: info,
                info,
            };
            actions.push({ type: "open", key });
            continue;
        }
        // A status change counts once it held for CONFIRM_CHECKS checks.
        const pending =
            info.kind === incident.kind
                ? null
                : {
                      kind: info.kind,
                      count:
                          incident.pending?.kind === info.kind
                              ? incident.pending.count + 1
                              : 1,
                  };
        const moved = pending && pending.count >= CONFIRM_CHECKS;
        const kind = moved ? info.kind : incident.kind;
        open[key] = {
            ...incident,
            kind,
            pending: moved ? null : pending,
            info,
        };
        actions.push({ type: "update", key });
    }

    for (const [key, incident] of Object.entries(open)) {
        if (found[key]) continue;
        const gpu = key.startsWith("gpu:");
        const independent =
            gpu ||
            key === "d1" ||
            incident.kind === "SOURCE_DOWN" ||
            hasIncidentUpdates(incident);
        if (found.gen && key !== "enter" && !independent) continue;
        if (found.analytics && !HOSTS[key] && !independent) continue;
        // Model incidents get a complete five-minute sample even after their
        // rolling detection condition clears. The sample decides recovery.
        if (modelOf(key)) {
            if (incident.pending) open[key] = { ...incident, pending: null };
            actions.push({ type: "update", key });
            continue;
        }
        if (gpu) {
            clears[key] = (state.clears?.[key] ?? 0) + 1;
            if (clears[key] < GPU_RECOVER_CHECKS) continue;
        }
        delete open[key];
        actions.push({
            type: "close",
            key,
            incident: {
                ...incident,
                closedAt: now,
            },
        });
    }

    for (const incident of Object.values(open))
        if (hasIncidentUpdates(incident)) recordUpdate(incident, now);
    return { actions, state: { open, streaks, clears } };
}

// Infrastructure incidents still use diagnostic notes.
export function snapshot({ kind, info }) {
    return {
        kind,
        worst: info.worst ?? null,
        severe: info.severe ?? null,
    };
}

export function noteworthy(before, now) {
    if (now.kind !== before.kind)
        return `status changed from ${before.kind} to ${now.kind}`;
    if (
        now.worst != null &&
        before.worst != null &&
        now.worst >= 2 * before.worst
    )
        return `worst minute went from ${before.worst} to ${now.worst} failed requests`;
    if (before.severe === false && now.severe)
        return "error bursts became sustained or hit a large share of requests";
    return null;
}

// As many ":MM" as fit a card row.
const MAX_BURST_MINUTES = 9;
const fit = (s) => (s.length > 38 ? `${s.slice(0, 37)}…` : s);
const unix = (ms) => Math.round(ms / 1000);

// "2 h 01 min", "47 min", "under 1 min".
export function duration(ms) {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 1) return "under 1 min";
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

// A phone shows about 49 characters of a code block: a row's text fits in
// ROW_MAX inside the box's borders.
const ROW_MAX = 45;
// `text` in pieces of at most `size`, each cut after a /, -, :, _ or space
// where there is one, so ids and errors break where they read well.
function wrap(text, size) {
    const rows = [];
    while (text.length > size) {
        const head = text.slice(0, size);
        const at = Math.max(
            ...["/", "-", ":", "_", " "].map((c) => head.lastIndexOf(c)),
        );
        const cut = at > 0 ? at + 1 : size;
        rows.push(text.slice(0, cut).trimEnd());
        text = text.slice(cut).trimStart();
    }
    return [...rows, text];
}

// A box titled with the alert and what it is about. It is as wide as its
// title or its longest row needs. The title is drawn in the card's colour
// (an ansi block): Discord on desktop shows it, the phone shows plain text.
// `whole` keeps every value whole, for cards whose rows are model ids and
// errors: a value too long for a phone continues on rows of its own.
export function panel(title, lines, color, { whole = false } = {}) {
    const width = Math.max(8, ...lines.map(([field]) => field.length + 1));
    const body = lines.flatMap(([field, value]) =>
        whole
            ? wrap(String(value), ROW_MAX - width).map(
                  (piece, i) => `${(i ? "" : field).padEnd(width)}${piece}`,
              )
            : [`${field.padEnd(width)}${fit(String(value))}`],
    );
    // A whole card needs no dash after its title, so its longest title fits
    // a phone too.
    const inner = Math.max(
        30,
        title.length + (whole ? 1 : 2),
        ...body.map((t) => t.length),
    );
    const rgb = [color >> 16, (color >> 8) & 255, color & 255].join(";");
    return [
        "```ansi",
        `┌─ \u001b[38;2;${rgb}m${title}\u001b[0m ${"─".repeat(inner - title.length - 1)}┐`,
        ...body.map((t) => `│ ${t.padEnd(inner)} │`),
        `└${"─".repeat(inner + 2)}┘`,
        "```",
    ].join("\n");
}

// "2026-10-31 00:00 UTC".
const utc = (ms) =>
    `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

// A release clears current accounts and prevents restrictions on future signups.
// Commands run from enter.pollinations.ai/; the validated domain is safe in
// both shell strings and the SQL predicate.
export function releaseCommands(domain) {
    try {
        const sql = releaseDomainSql(domain);
        return [
            `npx wrangler kv key put --binding SETUP_HOLDS --env production --remote 'release:${domain}' released`,
            `npx wrangler d1 execute DB --env production --remote --command "${sql}"`,
        ];
    } catch {
        return ["(no command: unexpected domain, check it by hand)"];
    }
}

function commands({ kind, info }) {
    if (kind !== "SIGNUP_BURST" || info.hold !== "held") return [];
    return [
        `Release the domain and its accounts:
\`\`\`
${releaseCommands(info.domain).join("\n")}
\`\`\``,
    ];
}

const LABEL = {
    GEN_DOWN: "DOWN",
    PUBLIC_DOWN: "DOWN",
    UPSTREAM_DOWN: "DOWN",
    ENTER_DOWN: "DOWN",
    ENTER_THROTTLED: "DEGRADED",
    D1_PRESSURE: "DEGRADED",
    ANALYTICS_DOWN: "BLIND",
    PLATFORM_DROP: "DEGRADED",
    DEGRADED: "DEGRADED",
    WATCH_DOWN: "DOWN",
    SIGNUP_BURST: "QUEST BALANCE RESTRICTED",
    LEGACY_DOWN: "DEGRADED",
    COMMUNITY_DOWN: "DOWN",
    PAYMENTS_FAILING: "FAILING",
    SIGN_IN_FAILING: "FAILING",
    JOB_STALE: "STALE",
    GPU_MISSING: "CAPACITY REDUCED",
    EARLY_ERRORS: "ERROR BURST",
    MEMORY_EXCEEDED: "OUT OF MEMORY",
    LOCKOUT: "POSSIBLE LOCKOUT",
    SOURCE_DOWN: "MONITOR BLIND",
};
const SUBJECT = {
    gen: "gen Worker",
    public: "gen.pollinations.ai",
    upstream: "gen.myceli.ai",
    enter: "enter.pollinations.ai",
    d1: "Enter database (D1)",
    analytics: "model status data",
    platform: "platform-wide",
    watch: "infra-watch",
    community: "community monitor",
    payments: "payments",
    signin: "sign-in (GitHub, Google)",
    lockout: "paid request limit",
    memoryFeed: "Worker memory checks",
    holdsFeed: "lockout checks",
};
// Sign-up cards are about an email domain.
const DOMAIN_KEY = /^signup:/;
const subjectOf = (key) =>
    key.startsWith("model:")
        ? key.slice(6)
        : DOMAIN_KEY.test(key)
          ? `domain ${key.replace(DOMAIN_KEY, "")}`
          : key.startsWith("legacy:")
            ? `legacy ${key.slice(7)} bridge`
            : key.startsWith("stale:")
              ? STALE_JOBS[key.slice(6)].name
              : key.startsWith("gpu:")
                ? `${GPU_POOLS[key.slice(4)].name} GPU pool`
                : key.startsWith("memory:")
                  ? (MEMORY_WORKERS[key.slice(7)] ?? key.slice(7))
                  : SUBJECT[key];
function titleOf(key, info) {
    if (key !== "early") return subjectOf(key);
    if (info.d1 * 2 >= info.failures) return "Enter database (D1)";
    if (info.r2 * 2 >= info.failures)
        return "R2 failed to save generation results";
    return "requests without a model label";
}

// An open card's colour by severity: red down, orange degraded. A recovered
// model is always green.
const RED = 0xe24b4a;
// Amber: a model card whose failures reached no caller, and community cards.
export const AMBER = 0xef9f27;
export const COLOR = {
    GEN_DOWN: RED,
    PUBLIC_DOWN: RED,
    UPSTREAM_DOWN: RED,
    ENTER_DOWN: RED,
    ENTER_THROTTLED: 0xd85a30,
    D1_PRESSURE: 0xd85a30,
    ANALYTICS_DOWN: RED,
    PLATFORM_DROP: RED,
    DEGRADED: 0xd85a30,
    WATCH_DOWN: RED,
    // A farm signing up stands out like an outage, without the ping.
    SIGNUP_BURST: RED,
    LEGACY_DOWN: 0xd85a30,
    COMMUNITY_DOWN: RED,
    PAYMENTS_FAILING: RED,
    SIGN_IN_FAILING: RED,
    JOB_STALE: RED,
    GPU_MISSING: RED,
    EARLY_ERRORS: RED,
    MEMORY_EXCEEDED: RED,
    LOCKOUT: RED,
    SOURCE_DOWN: RED,
};
const GREEN = 0x639922;
const NEUTRAL = 0x95a5a6;
// Early errors that are neither sustained nor a large share of requests.
const calm = (incident) =>
    incident.kind === "EARLY_ERRORS" && incident.info.severe === false;
// Orange until `severe`: a lone error burst or memory kill, one account's
// lockout.
const statusColor = (incident) =>
    incident.info?.severe === false ? COLOR.DEGRADED : COLOR[incident.kind];

// An AI line's colour: its card's status while open, green for the closing
// line, so the last circle marks the end.
export const lineColor = (incident) =>
    incident.closedAt != null ? GREEN : statusColor(incident);

// Each AI line's circle, in its colour (lineColor), so the lines show how
// the incident moved. Emoji, since the lines sit outside the box, where
// Discord shows local times but no coloured text.
const BADGE = {
    [RED]: "🔴",
    [COLOR.DEGRADED]: "🟠",
    [AMBER]: "🟡",
    [GREEN]: "🟢",
    [NEUTRAL]: "⚪",
};

// While the AI is writing a line, the card ends with this.
export const CHECKING = "*checking why…*";

// An AI line counts as on its way for at most this long: a restart drops the
// in-memory task, and its saved pending flag must not block the card forever.
const PENDING_MS = 10 * 60 * 1000;
export const waiting = (record, now) =>
    Boolean(record.pending) &&
    record.pendingAt != null &&
    now - record.pendingAt < PENDING_MS;

// Who an opening card pings: a model that failed a single account in the 15
// minutes its detection looked at never (not just in its last 5-minute
// sample), a Myceli-only hostname neither (users are fine), a lone small error
// burst neither, a burst of mostly D1 errors neither while the D1 card, which
// pinged for the same stall, is open; a stale job as STALE_JOBS says; every
// other alert does.
export function pings(incident, open = {}) {
    const { kind, info } = incident;
    if (["UPSTREAM_DOWN", "SIGNUP_BURST"].includes(kind)) return false;
    if (calm(incident)) return false;
    if (kind === "EARLY_ERRORS" && open.d1 && info.d1 * 2 >= info.failures)
        return false;
    if (kind === "JOB_STALE") return STALE_JOBS[info.job].ping;
    if (kind === "DEGRADED" && info.model)
        return incident.affectedAccounts !== 1;
    return true;
}

// Server errors first, then each payment with its Stripe ids, oldest first.
const MAX_PAYMENTS = 3;
const MAX_LOCKOUTS = 3;
const minute = (at) => `${at.slice(5, 16)} UTC`;
function paymentRows(rows) {
    const errors = rows.filter((r) => r.kind === "server_error");
    const unpaid = rows
        .filter((r) => r.kind === "not_credited")
        .sort((a, b) => a.at.localeCompare(b.at));
    const shown = unpaid.slice(0, MAX_PAYMENTS);
    return [
        ...errors.flatMap((r) => [
            ["5XX", r.id],
            ["", `${r.n}x ${r.reason} in 15 min, last ${minute(r.at)}`],
        ]),
        ...shown.flatMap((r) => [
            ["PAID", r.id],
            ...(r.ref ? [["", r.ref]] : []),
            [
                "",
                `$${(r.amount_cents / 100).toFixed(2)} ${r.ref ? "auto top-up" : "pack"}, ${minute(r.at)}`,
            ],
            ["", "no credit recorded"],
        ]),
        ...(unpaid.length > shown.length
            ? [["", `+${unpaid.length - shown.length} more payments`]]
            : []),
    ];
}

function specialCardStatus({ kind, info, closedAt }) {
    const closed = closedAt != null;
    if (kind === "PAYMENTS_FAILING") {
        if (!closed)
            return {
                status: "FAILING",
                color: COLOR.PAYMENTS_FAILING,
                rows: paymentRows(info.rows),
            };
        if (info.credited)
            return {
                status: "PAYMENT CREDITED",
                color: GREEN,
                rows: [
                    ["INVOICE", info.rows[0].ref],
                    ["CREDIT", "Invoice credit confirmed"],
                ],
            };
        return {
            status: "PAYMENT ALERT CLEARED",
            color: GREEN,
            rows: [["CHECK", "No payment alerts in the current window"]],
        };
    }
    if (kind !== "SIGNUP_BURST") return null;
    const released = info.hold === "released";
    const status = released
        ? "DOMAIN HOLD RELEASED"
        : info.sweepPending
          ? "QUEST RESTRICTION PENDING"
          : "QUEST SPENDING RESTRICTED";
    return {
        status,
        color: released ? GREEN : COLOR.SIGNUP_BURST,
        rows: [
            [
                "SIGNUPS",
                info.burstEnded
                    ? `${info.accounts} in last reported burst`
                    : `${info.accounts} in 24h`,
            ],
            ["SINCE", utc(info.since * 1000)],
            [
                "QUEST",
                released
                    ? "Domain hold released by a maintainer"
                    : info.sweepPending
                      ? "Restriction pending; Paid usable"
                      : "Domain hold active; Paid usable",
            ],
        ],
    };
}

// Rows of an infrastructure card.
function openRows(incident) {
    const { info, kind } = incident;
    if (kind === "GEN_DOWN")
        return [
            ["WHY", "both hostnames failing:"],
            ["", "gen.pollinations.ai  DOWN"],
            ["", "gen.myceli.ai        DOWN"],
            ["", "-> the Worker itself, not DNS"],
        ];
    if (kind === "PUBLIC_DOWN" || kind === "UPSTREAM_DOWN") {
        const pub = kind === "PUBLIC_DOWN";
        return [
            ["WHY", "one hostname failing:"],
            ["", `gen.pollinations.ai  ${pub ? "DOWN" : "up"}`],
            ["", `gen.myceli.ai        ${pub ? "up" : "DOWN"}`],
            [
                "",
                pub
                    ? "-> domain/DNS/route; Worker OK"
                    : "-> Myceli domain/route; users OK",
            ],
        ];
    }
    if (kind === "ENTER_THROTTLED")
        return [
            ["WHY", "Enter key check rate-limited"],
            ["LATEST", info.error],
        ];
    if (kind === "D1_PRESSURE")
        return [
            ["WINDOW", "last 3 completed minutes"],
            ["OVERLOADS", `${info.overloads} D1 calls`],
            ...(info.slow
                ? [["LATENCY", `mean ${D1_SLOW_MS}+ ms in consecutive minutes`]]
                : []),
        ];
    if (kind === "SIGN_IN_FAILING")
        return [
            [
                "SESSION",
                `${info.completed} of ${info.returned} returns 30m (${Math.round((100 * info.completed) / info.returned)}%)`,
            ],
            ["", "normally about 96% get one"],
            ["", "back from GitHub/Google, no session"],
        ];
    if (kind === "ENTER_DOWN")
        return [
            ["WHY", `key check failing ${CONFIRM_CHECKS}x`],
            ["ERROR", info.error],
            ["", "API key validation affected"],
        ];
    if (kind === "EARLY_ERRORS")
        return [
            ["FAILED", `${info.failures} requests in 30 min`],
            ["WORST", `${info.worst} reqs failed in 1 min`],
            ...(info.worstOk != null
                ? [
                      [
                          "TRAFFIC",
                          `${info.worst + info.worstOk} requests in that minute`,
                      ],
                  ]
                : []),
            [
                "CAUSE",
                [
                    ...(info.r2 ? [`${info.r2} R2`] : []),
                    `${info.d1} database`,
                    `${info.failures - info.d1 - (info.r2 ?? 0)} other`,
                ].join(", "),
            ],
            // The bad minutes, newest last: a steady rhythm points at a job.
            ...(info.minutes?.length > 1
                ? [["AT", info.minutes.slice(-MAX_BURST_MINUTES).join(" ")]]
                : []),
            ["LAST", utc(info.lastAt)],
            ["ROUTE", info.route],
        ];
    if (kind === "SOURCE_DOWN")
        return [
            ["SOURCE", info.source],
            ["FAILED", `${CONFIRM_CHECKS} consecutive checks`],
            ["ACTION", "Check credentials and data access"],
        ];
    if (kind === "ANALYTICS_DOWN")
        return [
            ["WHY", `unreachable ${CONFIRM_CHECKS}x, gen is up`],
            [
                "",
                info.lockoutsPaused
                    ? "model alerts and lockout checks paused"
                    : "model alerts paused",
            ],
        ];
    if (kind === "WATCH_DOWN")
        return [
            [
                "WHY",
                info.reachable
                    ? "no completed check for 10+ min"
                    : "/health unreachable",
            ],
            ["", "model and outage alerts paused"],
        ];
    if (kind === "COMMUNITY_DOWN")
        return [
            ["WHY", "community cycles failing or stuck"],
            ...(info.error ? [["ERROR", info.error]] : []),
            ["", "probes and community posts paused"],
        ];
    if (kind === "GPU_MISSING")
        return [
            ["ACTIVE", `${info.active} of ${info.expected} registered`],
            ["WHY", `below expected capacity ${CONFIRM_CHECKS}x`],
            ["", "image generation capacity reduced"],
        ];
    if (kind === "JOB_STALE") {
        const job = STALE_JOBS[info.job];
        return [
            // The pipe looks back one day: older means no row at all.
            [
                "NEWEST",
                info.ageSeconds < 86_400
                    ? `${duration(info.ageSeconds * 1000)} old`
                    : "none in the last day",
            ],
            ["MAX", duration(job.maxSeconds * 1000)],
            ["", job.effect],
        ];
    }
    if (kind === "LEGACY_DOWN") {
        const rows = [
            [
                "REQS",
                `${info.last_hour_requests} last hour, median ${info.median_requests}`,
            ],
        ];
        if (
            info.last_hour_success < info.median_success / 2 &&
            info.last_hour_top_error?.length
        )
            rows.push(["WHY", `top error ${info.last_hour_top_error[0]}`]);
        return rows;
    }
    if (kind === "PLATFORM_DROP")
        return [
            ["REQS", `${info.now10} last 10m`],
            ["", `baseline ${Math.round(info.baseline10)}`],
        ];
    return [];
}

// How long an incident lasted. Early errors come in bursts of seconds and
// their card stays open for the 30-minute window: from the first bad minute
// to the end of the last.
export const lasted = (incident) =>
    incident.kind === "EARLY_ERRORS"
        ? incident.info.lastAt + 60_000 - incident.start.firstAt
        : incident.closedAt - incident.openedAt;

export function cardFooter(incident) {
    if (incident.closedAt == null)
        return `### ⏱️ Open · detected <t:${unix(incident.openedAt)}:R>`;
    const label = incident.kind === "EARLY_ERRORS" ? "Burst lasted" : "Lasted";
    return `### ⏱️ ${label} ${duration(lasted(incident))}`;
}

// Discord webhook embed descriptions accept at most 4,096 characters.
const EMBED_DESCRIPTION_LIMIT = 4096;
const localTime = (at) => `<t:${unix(at)}:t>`;

// A route's failed attempt may be retried. Only final failures reach callers.
function impactBadge(finalFailures, providerFailed, attempts) {
    if (finalFailures > 0) return "🔴";
    if (providerFailed && finalFailures === 0) return "🟡";
    if (!providerFailed && attempts > 0) return "🟢";
    return "⚪";
}

// A failed fallback is red even if the next fallback succeeded. Keep
// final request counts separate from the health of individual attempts.
function sampleSeverity(sample) {
    if (sample?.requests == null) return 0;
    if (sample.failures > 0) return 4;
    if (sample.routes?.some((r) => r.fallback && r.failures > 0)) return 3;
    if (sample.routes?.some((r) => r.failures > 0)) return 2;
    return sample.requests > 0 ? 1 : 0;
}

export function routeBadge(sample) {
    return ["⚪", "🟢", "🟡", "🔴", "🔴"][sampleSeverity(sample)];
}

// Keep the most severe sample even when it leaves the rolling history.
export function worseSample(previous, sample) {
    if (!previous) return sample;
    const change = sampleSeverity(sample) - sampleSeverity(previous);
    if (change) return change > 0 ? sample : previous;
    return sample.failures > previous.failures ? sample : previous;
}

function sampleBlock(sample) {
    const {
        at,
        from,
        state,
        requests,
        failures,
        callers,
        failing_callers,
        routes,
    } = sample;
    const lines = [];
    const time =
        from != null && at - from < 5 * 60_000
            ? `${localTime(from)}–${localTime(at)}`
            : localTime(at);
    const providerFailed = routes?.some((route) => route.failures > 0);
    const badge = impactBadge(failures, providerFailed, requests);
    lines.push(`**${badge} ${time} · ${state}**`);
    if (requests == null) {
        lines.push("Request and account counts unavailable");
    } else if (requests > 0) {
        lines.push(`${failures} out of ${requests} requests failed`);
        if (failing_callers > 0)
            lines.push(`${failing_callers} out of ${callers} accounts hit`);
    }
    let fallback = 0;
    for (const route of routes ?? []) {
        let count = `${route.failures} out of ${route.attempts} failed`;
        if (route.attempts === 0)
            count = route.excluded
                ? `${route.excluded} excluded (4xx)`
                : "No attempts";
        if (route.provider === NO_PROVIDER) {
            lines.push(`• Pollinations · no provider called · ${count}`);
            continue;
        }
        const role = route.fallback ? `Fallback ${++fallback}` : "Primary";
        lines.push(`• ${role} · ${route.provider} · ${count}`);
    }
    return lines.join("\n");
}

function modelCard(model, incident) {
    const { openedAt, closedAt, affectedAccounts, timeline = [] } = incident;
    const closed = closedAt != null;
    const lastCountUnavailable = timeline.at(-1)?.requests == null;
    const color = closed
        ? GREEN
        : affectedAccounts > 0 || timeline.some((sample) => sample.failures > 0)
          ? RED
          : lastCountUnavailable
            ? NEUTRAL
            : AMBER;
    const label = closed ? "RECOVERED" : "OPEN";
    const title = `${label} · ${model}`;
    const panelRows = [];
    // A long model ID wraps as a value instead of making the box wider than a phone.
    if (title.length > ROW_MAX) panelRows.push(["MODEL", model]);
    if (affectedAccounts > 0)
        panelRows.push([
            "IMPACT",
            `${lastCountUnavailable ? "At least " : ""}${affectedAccounts} unique ${affectedAccounts === 1 ? "account" : "accounts"} hit overall`,
        ]);
    const header = [
        panel(title.length > ROW_MAX ? label : title, panelRows, color, {
            whole: true,
        }),
        `Detected ${localTime(openedAt)}${closed ? ` · Recovered ${localTime(closedAt)}` : ""}`,
    ];

    // Old stored timelines can contain several 4xx-only or idle windows.
    const visible = timeline.filter(
        (sample) =>
            sample.requests !== 0 ||
            sample.routes?.some((route) => route.failures > 0),
    );
    if (visible.length)
        header.push("", "**5-minute updates**", "Server errors · excludes 4xx");
    return timelineCard(incident, header, color, visible.map(sampleBlock));
}

function timelineCard(incident, header, color, blocks) {
    const footer = `\n\n${cardFooter(incident)}`;
    const omitted = "\n_Earlier updates omitted._";
    const heading = header.join("\n");
    let history = "";
    let truncated = incident.timelineTruncated;
    for (let i = blocks.length - 1; i >= 0; i--) {
        const block = blocks[i];
        if (
            heading.length +
                footer.length +
                omitted.length +
                history.length +
                block.length +
                2 >
            EMBED_DESCRIPTION_LIMIT
        ) {
            truncated = true;
            break;
        }
        history = `\n\n${block}${history}`;
    }
    return {
        text: `${heading}${truncated ? omitted : ""}${history}${footer}`,
        ping: incident.pinged ?? pings(incident),
        color,
    };
}

const hasIncidentUpdates = ({ kind }) =>
    kind === "MEMORY_EXCEEDED" || kind === "LOCKOUT";
const impact = (info) => info.kills ?? info.accounts.length;
const invocations = (n) => `${n} invocation${n === 1 ? "" : "s"}`;

function updateDetail(info) {
    if (info.kind === "MEMORY_EXCEEDED")
        return `${invocations(info.kills)} exceeded memory in 30 min`;
    const n = info.accounts.length;
    const accounts = `${n} account${n === 1 ? "" : "s"} with ${HOLD_LIMIT}+ holds aged 15 min or more`;
    if (info.accounts.some((a) => a.refusals == null)) return accounts;
    const refusals = total(info.accounts, "refusals");
    return `${accounts}\n${refusals} refusal${refusals === 1 ? "" : "s"} in 30 min`;
}

// Overlapping checks report many of the same failures. Keep the highest
// observed count, never the sum of rolling windows.
function recordUpdate(incident, at) {
    const { info, peak, timeline = [] } = incident;
    if (
        !peak ||
        impact(info) > impact(peak) ||
        (info.accounts &&
            impact(info) === impact(peak) &&
            total(info.accounts, "refusals") > total(peak.accounts, "refusals"))
    ) {
        incident.peak = info;
        incident.peakAt = at;
    }
    const previous = timeline.at(-1);
    const detail = updateDetail(info);
    const color = statusColor(incident);
    // Expiring minutes alone do not add history unless severity changes.
    if (
        previous?.color === color &&
        (info.kills != null
            ? info.lastAt === previous.lastAt && info.kills <= previous.kills
            : previous.detail === detail)
    )
        return;
    let state = previous ? "Updated" : "Detected";
    if (previous && color !== previous.color)
        state = info.severe ? "Escalated" : "Easing";
    incident.timeline = [
        ...timeline,
        { at, state, detail, color, lastAt: info.lastAt, kills: info.kills },
    ];
    if (incident.timeline.length > 12) {
        incident.timeline.shift();
        incident.timelineTruncated = true;
    }
}

function impactRows({ kind, closedAt, info: latest, peak }) {
    const closed = closedAt != null;
    const info = closed ? peak : latest;
    if (kind === "MEMORY_EXCEEDED")
        return [
            ["WORKER", info.worker],
            ...info.versions.slice(0, 3).map((v, i) => [i ? "" : "VERSION", v]),
            [
                closed ? "PEAK" : "KILLED",
                `${invocations(info.kills)} in 30 min`,
            ],
            ...(info.severe ? [["", "3 or more within 10 minutes"]] : []),
            ["LAST", utc(latest.lastAt)],
            ["", "128 MB isolate limit (error 1102)"],
            ...(!closed ? [["", "wallet holds may remain"]] : []),
        ];
    if (kind === "LOCKOUT") {
        const shown = info.accounts.slice(0, MAX_LOCKOUTS);
        return [
            closed
                ? [
                      "PEAK",
                      `${info.accounts.length} suspected lockout${info.accounts.length === 1 ? "" : "s"} at once`,
                  ]
                : [
                      "ACCOUNTS",
                      `${info.accounts.length} refused every paid request`,
                  ],
            ...shown.flatMap((a) => [
                ["USER", a.user_id],
                [
                    "",
                    `${a.holds} holds since ${utc(a.oldest * 1000).slice(11)}`,
                ],
                [
                    "",
                    a.refusals == null
                        ? "Previously refused, holds still active"
                        : `${a.refusals} refusals in 30 min`,
                ],
            ]),
            ...(info.accounts.length > shown.length
                ? [["", `+${info.accounts.length - shown.length} more`]]
                : []),
            ["", "holds 15+ min old, count for 1 h"],
        ];
    }
}

function incidentCard(key, incident) {
    const { kind, openedAt, closedAt, timeline = [] } = incident;
    const closed = closedAt != null;
    const color = closed ? GREEN : statusColor(incident);
    const label = closed ? "RECOVERED" : LABEL[kind];
    const rows = impactRows(incident);
    if (closed) rows.unshift(["ISSUE", LABEL[kind]]);
    const header = [
        panel(`${label}: ${subjectOf(key)}`, rows, color),
        `Detected ${localTime(openedAt)}${closed ? ` · Recovered ${localTime(closedAt)}` : ""}`,
        "",
        "**Incident updates**",
    ];
    const blocks = timeline.map(
        (entry) =>
            `**${BADGE[entry.color]} ${localTime(entry.at)} · ${entry.state}**\n${entry.detail}`,
    );
    if (closed)
        blocks.push(
            `**🟢 ${localTime(closedAt)} · Recovered**\n${kind === "LOCKOUT" ? "No suspected lockouts in the latest check" : "No memory failures for 30 minutes"}`,
        );
    return timelineCard(incident, header, color, blocks);
}

// A closing card states what the latest check established. Keep the burst
// evidence since its duration is measured between the first and last bad minutes.
function closedStatus(incident) {
    const { kind, info } = incident;
    const color = GREEN;
    if (kind === "EARLY_ERRORS")
        return { status: "BURST ENDED", rows: openRows(incident), color };
    if (kind === "GPU_MISSING")
        return {
            status: "CAPACITY RESTORED",
            rows: [
                [
                    "ACTIVE",
                    incident.activeAtClose == null
                        ? "expected capacity available"
                        : `${incident.activeAtClose} of ${info.expected} registered`,
                ],
            ],
            color,
        };
    if (kind === "JOB_STALE")
        return {
            status:
                GEN_HEARTBEATS.includes(info.job) || info.job === "d1_copy"
                    ? "JOB CURRENT"
                    : "FEED CURRENT",
            rows: [["CHECK", "fresh update received"]],
            color,
        };
    const checks = {
        GEN_DOWN: "Gen responds to its health check",
        PUBLIC_DOWN: "public hostname responds",
        UPSTREAM_DOWN: "upstream hostname responds",
        ENTER_DOWN: "API key check responds",
        ENTER_THROTTLED: "API key check responds",
        D1_PRESSURE: "D1 overload and latency thresholds cleared",
        ANALYTICS_DOWN: "model status data available",
        PLATFORM_DROP: "traffic alert threshold cleared",
        LEGACY_DOWN: "hourly traffic and reliability recovered",
        COMMUNITY_DOWN: "community cycle alert cleared",
        WATCH_DOWN: "monitor checks resumed",
        SIGN_IN_FAILING: "sign-ins create sessions again",
        SOURCE_DOWN: "Data access restored",
    };
    return { status: "RECOVERED", rows: [["CHECK", checks[kind]]], color };
}

// Model cards show measurements. Infrastructure cards keep the diagnostic notes.
// Mentions stay those of the opening post, so edits never change them.
export function renderCard(
    key,
    incident,
    { lines = [], checking = false } = {},
) {
    const model = modelOf(key);
    if (model) return modelCard(model, incident);
    if (hasIncidentUpdates(incident)) return incidentCard(key, incident);
    const closed = incident.closedAt != null;
    const status =
        specialCardStatus(incident) ??
        (closed
            ? closedStatus(incident)
            : {
                  status: LABEL[incident.kind],
                  color: statusColor(incident),
                  rows: openRows(incident),
              });
    const { color, rows } = status;
    const parts = [
        panel(`${status.status}: ${titleOf(key, incident.info)}`, rows, color),
    ];
    const timing = `Detected ${localTime(incident.openedAt)}`;
    parts.push(
        closed ? `${timing} · Closed ${localTime(incident.closedAt)}` : timing,
    );
    for (const line of lines)
        parts.push(
            [BADGE[line.color], `<t:${unix(line.at)}:t>`, line.text]
                .filter(Boolean)
                .join(" "),
        );
    if (checking) parts.push(CHECKING);
    if (!closed) parts.push(...commands(incident));
    parts.push(cardFooter(incident));
    return {
        text: parts.join("\n"),
        ping: incident.pinged ?? pings(incident),
        color,
    };
}

// Heartbeat: infra-watch's own liveness, judged from outside Cloudflare by
// heartbeat.mjs (GitHub Actions). A last completed check this old means the
// watcher is down.
export const STALE_MS = 10 * 60 * 1000;

// One heartbeat run. The watcher being down is an incident with one card,
// like any other: posted with a ping when checks stop, left alone while they
// stay stopped, closed when they resume. `checkedAt` is infra-watch's
// last completed check, or null if /health didn't answer. `state.incident`
// is the open incident with its card's message id. Returns the card to post
// or the edit to make, and the state to keep once Discord has it.
export function heartbeat(state, checkedAt, now) {
    const fresh = checkedAt != null && now - checkedAt < STALE_MS;
    const { incident } = state;
    if (!incident) {
        if (fresh) return { state };
        const opened = {
            kind: "WATCH_DOWN",
            // Down since its last completed check, when known.
            openedAt: checkedAt ?? now,
            info: { reachable: checkedAt != null },
        };
        return {
            post: renderCard("watch", opened),
            state: { incident: opened },
        };
    }
    if (!fresh) return { state };
    const closed = { ...incident, closedAt: checkedAt };
    return {
        edit: { id: incident.messageId, card: renderCard("watch", closed) },
        state: {},
    };
}
