// Plain alert rules over public `/models/status` data, and the incident
// cards they drive. No AI, no secrets.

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
// 429s in 10 minutes. Over Dec 15-22, 2026 normal peaks stayed under 4,000;
// every reading above 5,000 was a flood on the Classic image API.
const FLOOD_MIN_429S = 5000;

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

// Show the highest-volume models in each daily section. A model needs at
// least 10 outcomes and either 100 outcomes or 1% of its eligible requests.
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

function dailyRate(count, total) {
    const rate = Math.round((10_000 * count) / total) / 100;
    if (rate === 0) return "<0.01%";
    if (rate === 100 && count < total) return "<100%";
    return `${rate}%`;
}

function dailyRows(
    heading,
    column,
    models,
    { rate = false, accounts = false } = {},
) {
    if (!models.length) return [];
    const shown = models
        .sort((a, b) => b.count - a.count)
        .slice(0, DAILY_MAX_ROWS);
    const columns = (name, count, percent, affected) =>
        name.padEnd(DAILY_NAME) +
        count.padStart(8) +
        (rate ? percent.padStart(8) : "") +
        (accounts ? affected.padStart(9) : "");
    return [
        columns(heading, column, "rate", "accounts"),
        ...shown.map(({ model, count, total, affected }) =>
            columns(
                shortName(model),
                count.toLocaleString("en-US"),
                rate ? dailyRate(count, total) : "",
                accounts ? affected.toLocaleString("en-US") : "",
            ),
        ),
        ...(models.length > shown.length
            ? [`+${models.length - shown.length} more`]
            : []),
    ];
}

export function dailyDigest(rows, official, day) {
    const server = [];
    const after = [];
    const before = [];
    const disconnects = [];
    const rescued = [];
    for (const row of rows) {
        const { model } = row;
        if (!official.has(model)) continue;

        const final5xx = Number(row.final_5xx);
        const total = Number(row.final_2xx) + final5xx;
        for (const [section, count, accounts] of [
            [after, row.after_4xx, row.accounts_after_4xx],
            [before, row.before_4xx, row.accounts_before_4xx],
            [disconnects, row.final_499, row.accounts_499],
        ]) {
            if (listed(Number(count), Number(row.final_requests)))
                section.push({
                    model,
                    count: Number(count),
                    affected: Number(accounts),
                });
        }
        if (listed(final5xx, total)) {
            server.push({
                model,
                count: final5xx,
                total,
                affected: Number(row.accounts_5xx),
            });
            continue;
        }

        // The pipe counts only rescues of a failed attempt, not 503 spills.
        const saved = Number(row.fallback_rescues);
        if (listed(saved, total)) rescued.push({ model, count: saved, total });
    }
    const sections = [
        dailyRows("FINAL 5XX", "failed", server, {
            rate: true,
            accounts: true,
        }),
        dailyRows("FINAL 4XX AFTER CALL", "count", after, { accounts: true }),
        dailyRows("FINAL 4XX BEFORE CALL", "count", before, { accounts: true }),
        dailyRows("499 DISCONNECTS", "count", disconnects, { accounts: true }),
        dailyRows("FALLBACK SAVED IT", "saved", rescued, { rate: true }),
    ].filter((section) => section.length);
    if (!sections.length) return null;

    const color = server.length ? RED : AMBER;
    const date = new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
    });
    const lines = sections.flatMap((section, index) =>
        index ? ["", ...section] : section,
    );
    return {
        text: panel(
            `DAILY · ${date} UTC`,
            lines.map((line) => [line, ""]),
            color,
        ),
        color,
    };
}

// Requests that were not refused as client errors (rate limits, no balance,
// bad requests). Those come in bursts, and one ending is not a traffic drop.
export const traffic = (row) => row.total_requests - row.errors_4xx;
const sumRollups = (rows, value) =>
    rows
        .filter((row) => row.is_rollup)
        .reduce((sum, row) => sum + value(row), 0);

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
    const now10 = sumRollups(last10, traffic);
    const baseline10 = (sumRollups(last60, traffic) - now10) / 5;
    if (baseline10 >= PLATFORM_MIN_BASELINE && now10 < baseline10 / 2) {
        found.platform = { kind: "PLATFORM_DROP", now10, baseline10 };
    }
    const refused = sumRollups(last10, (row) => row.errors_429);
    if (refused >= FLOOD_MIN_429S) {
        const top = last10
            .filter((row) => row.is_rollup)
            .sort((a, b) => b.errors_429 - a.errors_429)[0];
        found.flood = {
            kind: "RATE_LIMIT_FLOOD",
            refused,
            // Community model names are chosen by their owners.
            model: official.has(top.model) ? top.model : "a community model",
            modelRefused: top.errors_429,
        };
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

// Gen confirms failures across two distinct five-minute probes. The
// minute-by-minute monitor must never count repeated reads as new probes.
export function gpuBackupAlerts(snapshot, open, now) {
    const found = {};
    const stale =
        snapshot?.routes &&
        Object.keys(snapshot.routes).length &&
        now - snapshot.at > 15 * 60_000;
    if (!snapshot?.routes || stale) {
        for (const [key, incident] of Object.entries(open))
            if (key.startsWith("backup:")) found[key] = incident.info;
        if (stale)
            found["backup:monitor"] = {
                kind: "SOURCE_DOWN",
                source: "GPU backup probes",
                stale: true,
            };
        return found;
    }
    for (const [host, { status, confirmed }] of Object.entries(
        snapshot.routes,
    )) {
        const key = `backup:route:${host}`;
        if (status !== 204 && (confirmed || open[key]))
            found[key] = { kind: "GPU_BACKUP", host, status };
    }
    return found;
}

// Gen reports every five minutes. A failed read keeps an open alert.
export function dubbingAlert(review, cleanup, open = {}) {
    // Only a new card pings. A pending cleanup must not silence a pause.
    const found = {};
    for (const [key, active, info] of [
        ["dubbing", review?.paused, { paused: true }],
        ["dubbingBilling", review?.events, { events: review?.events }],
        ["dubbingCleanup", cleanup?.alert, { cleanupFailed: true }],
    ]) {
        if (active) found[key] = { kind: "DUBBING_REVIEW", ...info };
        else if (active == null && open[key]) found[key] = open[key].info;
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

// Sign-in fails, per provider, at one of three steps. `rows` are the
// infra_watch_sign_in rows (one per provider, last 30 minutes); `probe` maps
// a provider to the error of its last two failed probes.
// - The probe failed twice in a row. It needs no traffic, so it also
//   covers the night.
// - The provider sends almost nobody back: of SIGN_IN_MIN_STARTS or more
//   started, under SIGN_IN_MIN_RETURN_SHARE returned. The worst half hour of
//   16 Nov-16 Dec 2026 was 16% for Google and 11% for GitHub; Google's
//   deleted client on 16-17 Dec returned 1 of 652.
// - Our callback fails: of SIGN_IN_MIN_RETURNS or more sent back, less those
//   `rejected` for a reason on the user's side (a stale link, another
//   browser), under SIGN_IN_MIN_SHARE got a session; normally about 96% do,
//   and 80% at the worst half hour of a week. Under SIGN_IN_FLOOR_SHARE of
//   all returns fails too: broken state handling on our side would show as
//   user-side reasons. Stale links alone left 31% on 18 Dec 2026.
// One card covers both providers. It holds for CONFIRM_CHECKS checks before
// opening.
const SIGN_IN_PROVIDERS = ["github", "google"];
const SIGN_IN_MIN_STARTS = 10;
const SIGN_IN_MIN_RETURN_SHARE = 0.05;
const SIGN_IN_MIN_RETURNS = 10;
const SIGN_IN_MIN_SHARE = 0.6;
const SIGN_IN_FLOOR_SHARE = 0.2;
export function signInFailing(rows, probe = {}) {
    const providers = SIGN_IN_PROVIDERS.flatMap((provider) => {
        const {
            started = 0,
            returned = 0,
            rejected = 0,
            completed = 0,
        } = rows.find((r) => r.provider === provider) ?? {};
        const ours = returned - rejected;
        if (probe[provider])
            return [{ provider, stage: "probe", error: probe[provider] }];
        if (
            started >= SIGN_IN_MIN_STARTS &&
            returned < SIGN_IN_MIN_RETURN_SHARE * started
        )
            return [{ provider, stage: "provider", started, returned }];
        if (
            (ours >= SIGN_IN_MIN_RETURNS &&
                completed < SIGN_IN_MIN_SHARE * ours) ||
            (returned >= SIGN_IN_MIN_RETURNS &&
                completed < SIGN_IN_FLOOR_SHARE * returned)
        )
            return [
                { provider, stage: "callback", returned, rejected, completed },
            ];
        return [];
    });
    return providers.length
        ? { signin: { kind: "SIGN_IN_FAILING", providers } }
        : {};
}

// What a signed-out browser meets at the provider's authorize URL: an error,
// or null when the provider would show its sign-in page. Google redirects a
// refused client to its error page and names the error (deleted_client,
// invalid_client, redirect_uri_mismatch, ...) in the protobuf `authError`.
// GitHub shows a signed-out visitor its login page whatever the client ID,
// so only an HTTP error tells anything there. A rate limit tells nothing:
// undefined. `url` is the authorize URL, for a relative `location`.
export function signInProbeError(provider, status, location, url) {
    if (status === 429) return undefined;
    if (provider === "google" && location?.includes("/signin/oauth/error")) {
        const authError = new URL(location, url).searchParams.get("authError");
        try {
            const bytes = atob(
                (authError ?? "").replace(/-/g, "+").replace(/_/g, "/"),
            );
            const name = bytes.match(/[a-z_]{4,}/)?.[0];
            if (name) return name;
        } catch {}
        return "Google refused the sign-in";
    }
    return status >= 400 ? `${provider} HTTP ${status}` : null;
}

// Consecutive failed probes per provider. A result is an error, null for a
// working sign-in, or undefined when rate-limited: that one changes nothing.
export function recordSignInProbes(previous = {}, results) {
    return Object.fromEntries(
        SIGN_IN_PROVIDERS.map((provider) => {
            const result = results[provider];
            if (result === undefined)
                return [provider, previous[provider] ?? { count: 0 }];
            return [
                provider,
                result
                    ? {
                          count: (previous[provider]?.count ?? 0) + 1,
                          error: result,
                      }
                    : { count: 0 },
            ];
        }),
    );
}

// The providers whose last two probes failed, with the latest error.
export const signInProbeFailures = (probes = {}) =>
    Object.fromEntries(
        Object.entries(probes)
            .filter(([, p]) => p.count >= 2)
            .map(([provider, p]) => [provider, p.error]),
    );

// Errors without a model label and D1 failures trigger while any minute of the
// last 30 had at least this many; quiet minutes have 0 to 6. They come in
// bursts of seconds, and per-model health never sees them: the first bad
// minute opens the card, and the 30-minute window keeps that one card open
// across bursts. `minutes` are the infra_watch_early_errors rows.
const EARLY_MIN_FAILURES = 25;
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
            error:
                (worst.d1_failures * 2 >= worst.failures
                    ? worst.d1_error
                    : worst.r2_failures * 2 >= worst.failures
                      ? worst.r2_error
                      : worst.api_error) || null,
            route: worst.top_route,
            bursts: bursts.length,
            failures: total(minutes, "failures"),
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

// Compare actual bad minutes, not the two overlapping lookback windows.
// Remember covered minutes so a cleared D1 incident cannot reappear as
// a new 30-minute burst. Never hide a separate non-database burst.
export function groupDatabase(found, open, rows, covered = [], errors) {
    const { d1 } = found;
    if (d1 && open.d1?.info.burst) d1.burst = open.d1.info.burst;
    if (!errors) return covered;
    const previous = new Set(covered);
    const matched = [];
    const remaining = [];
    for (const row of errors) {
        const pressure = d1 && rows?.find((r) => r.minute === row.minute);
        const underPressure =
            pressure &&
            (pressure.overloads > 0 ||
                (d1.slow && pressure.mean_ms >= D1_SLOW_MS));
        const database = row.d1_failures ?? 0;
        const matches =
            underPressure &&
            database * 2 >= row.failures &&
            row.failures >= EARLY_MIN_FAILURES;
        if (!matches && !previous.has(row.minute)) {
            remaining.push(row);
            continue;
        }
        // A separate R2 or API burst can happen in the very same minute.
        const other = {
            ...row,
            failures: row.failures - database,
            // The route and time span cover both causes, not just this subset.
            top_route: null,
            error_seconds: null,
            d1_failures: 0,
        };
        if (other.failures >= EARLY_MIN_FAILURES) remaining.push(other);
        if (underPressure && database) {
            matched.push(
                other.failures >= EARLY_MIN_FAILURES
                    ? {
                          ...row,
                          failures: database,
                          r2_failures: 0,
                          error_seconds: null,
                          top_route: null,
                      }
                    : row,
            );
            previous.add(row.minute);
        }
    }
    const standalone = earlyErrors(remaining).early;
    if (standalone) found.early = standalone;
    else delete found.early;
    if (!matched.length) return covered;
    // Keep an earlier request alert's receipt when D1 telemetry comes in late.
    const prior = open.early;
    if (
        prior &&
        !open.d1 &&
        prior.info.d1 * 2 >= prior.info.failures &&
        matched.some(({ minute }) => {
            const at = minuteMs(minute);
            return at >= prior.info.firstAt && at <= prior.info.lastAt;
        })
    ) {
        open.d1 = {
            ...prior,
            kind: d1.kind,
            start: d1,
            notifyD1: !prior.pinged,
        };
        delete open.early;
    }
    // Include quiet minutes for the window totals only when this is
    // the only burst. Another alert owns any independent bad minutes.
    const burst = earlyErrors(
        standalone
            ? matched
            : errors.filter(
                  (row) =>
                      row.failures < EARLY_MIN_FAILURES ||
                      matched.includes(row),
              ),
    ).early;
    if (burst && (!d1.burst || burst.worst >= d1.burst.worst)) d1.burst = burst;
    return [...previous].slice(-30);
}

// Workers watched for memory kills, by Cloudflare script name.
export const MEMORY_WORKERS = {
    "pollinations-gen-production": "gen Worker",
    "pollinations-enter-production": "Enter Worker",
};
// A Worker killed at its 128 MB isolate limit never sends its Tinybird event,
// so kills are read from Cloudflare's invocation analytics: `rows` are
// { at, worker, version, kills } per minute over the last 30 minutes. A
// Durable Object of those Workers is its own `worker`, its namespace id, with
// the Worker as `script`. The first kill opens the Worker's or Durable
// Object's card; it is red once MEMORY_SEVERE_KILLS fall within
// MEMORY_SEVERE_MS.
export const MEMORY_SEVERE_KILLS = 3;
export const MEMORY_SEVERE_MS = 10 * 60 * 1000;
export function memoryKills(rows) {
    const found = {};
    for (const worker of new Set(rows.map((r) => r.worker))) {
        const own = rows.filter((r) => r.worker === worker);
        const from = (start) =>
            own.filter((r) => r.at >= start && r.at - start < MEMORY_SEVERE_MS);
        found[`memory:${worker}`] = {
            kind: "MEMORY_EXCEEDED",
            worker,
            ...(own[0].script && { script: own[0].script }),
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
// and they count for HOLD_TTL_SECONDS: the account is refused every paid request.
// `rows` are the accounts refused at that limit in the last 30 minutes, plus
// accounts already alerted on, each with its `holds` older than
// STRANDED_HOLD_SECONDS. Of 6.6 million billed
// requests in the week to 14 Dec 2026, 165 ran longer than 10 minutes, so
// HOLD_LIMIT holds that old are rarely requests still running. Red at
// LOCKOUT_SEVERE_ACCOUNTS accounts at once: the platform, not one account.
export const HOLD_LIMIT = 5;
export const HOLD_TTL_SECONDS = 20 * 60;
export const STRANDED_HOLD_SECONDS = 10 * 60;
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
    "flood",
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
            key.startsWith("backup:") ||
            key === "d1" ||
            incident.kind === "SOURCE_DOWN" ||
            tracksPeak(incident);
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
        if (tracksPeak(incident)) recordPeak(incident, now);
    return { actions, state: { open, streaks, clears } };
}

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

function commands({ kind, info }) {
    if (kind === "DUBBING_REVIEW")
        return [
            "[Review and reset](https://github.com/pollinations/pollinations/blob/main/operations/README.md#dubbing-review)",
        ];
    if (kind !== "SIGNUP_BURST") return [];
    if (info.hold === "review" && !info.release)
        return [
            "[Check the marker and recover a missing hold start](https://github.com/pollinations/pollinations/blob/main/operations/README.md#signup-domain-releases)",
        ];
    if (info.hold !== "held") return [];
    return [
        `To release this domain, set \`release:${info.domain}\` to \`released\` in Cloudflare KV via production Enter’s SETUP_HOLDS binding. Infra Watch clears affected accounts.`,
    ];
}

const LABEL = {
    GEN_DOWN: "DOWN",
    PUBLIC_DOWN: "DOWN",
    UPSTREAM_DOWN: "DOWN",
    ENTER_DOWN: "DOWN",
    ENTER_THROTTLED: "DEGRADED",
    ANALYTICS_DOWN: "BLIND",
    PLATFORM_DROP: "DEGRADED",
    RATE_LIMIT_FLOOD: "429 FLOOD",
    DEGRADED: "DEGRADED",
    WATCH_DOWN: "DOWN",
    SIGNUP_BURST: "QUEST BALANCE RESTRICTED",
    LEGACY_DOWN: "DEGRADED",
    COMMUNITY_DOWN: "DOWN",
    PAYMENTS_FAILING: "FAILING",
    SIGN_IN_FAILING: "FAILING",
    GPU_MISSING: "CAPACITY REDUCED",
    GPU_BACKUP: "BACKUP UNAVAILABLE",
    DUBBING_REVIEW: "NEEDS REVIEW",
    SOURCE_DOWN: "MONITOR BLIND",
};
const SUBJECT = {
    gen: "gen Worker",
    public: "gen.pollinations.ai",
    upstream: "gen.myceli.ai",
    enter: "enter.pollinations.ai",
    analytics: "model status data",
    platform: "platform-wide",
    flood: "rate limits",
    watch: "infra-watch",
    community: "community monitor",
    payments: "payments",
    signin: "sign-in (GitHub, Google)",
    dubbing: "ElevenLabs dubbing",
    dubbingBilling: "ElevenLabs dubbing billing",
    dubbingCleanup: "ElevenLabs recording cleanup",
    memoryFeed: "Worker memory checks",
    holdsFeed: "lockout checks",
    "backup:monitor": "GPU backup checks",
};
// Only official models reach conditions()'s model alerts. Never export
// arbitrary card keys or subjects: signup cards include email domains.
export const incidentKey = (key) =>
    modelOf(key) ?? (Object.hasOwn(HOSTS, key) ? SUBJECT[key] : "");

// Sign-up cards are about an email domain.
const DOMAIN_KEY = /^signup:/;
const subjectOf = (key) =>
    DOMAIN_KEY.test(key)
        ? `domain ${key.replace(DOMAIN_KEY, "")}`
        : key.startsWith("legacy:")
          ? `legacy ${key.slice(7)} bridge`
          : key.startsWith("gpu:")
            ? `${GPU_POOLS[key.slice(4)].name} GPU pool`
            : key.startsWith("backup:route:")
              ? key.slice("backup:route:".length)
              : SUBJECT[key];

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
    RATE_LIMIT_FLOOD: 0xd85a30,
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
    GPU_BACKUP: AMBER,
    DUBBING_REVIEW: RED,
    EARLY_ERRORS: RED,
    MEMORY_EXCEEDED: RED,
    LOCKOUT: RED,
    SOURCE_DOWN: RED,
};
export const GREEN = 0x639922;
export const NEUTRAL = 0x95a5a6;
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

// The D1 total includes reservations, so it can fall as requests settle.
const backupLevels = [
    [100, RED],
    [75, COLOR.DEGRADED],
    [50, AMBER],
];

// The standalone heartbeat also imports these rules without the shared tree.
export function questBackupAlert(
    amount,
    sent,
    { recent, official },
    { QUEST_BACKUP_DAILY_CAP: cap, UNSIZED_HOLD: minimum },
) {
    // Gen can still admit one backup when exactly the minimum hold remains.
    const level = backupLevels.find(([percent]) =>
        percent === 100
            ? amount > cap - minimum
            : amount >= (cap * percent) / 100,
    );
    if (!level || level[0] <= sent) return null;
    const [percent, color] = level;
    const text = [
        `**$${amount.toFixed(2)} of $${cap.toFixed(2)} spent or reserved** today. Resets at midnight UTC.`,
        percent === 100
            ? `The $${minimum.toFixed(2)} minimum reservation no longer fits. Paid-only backups require paid credit. Quest-only keys skip them.`
            : "Check primary providers for failures before the shared budget runs out.",
    ];
    // Status rows cover all payment types. D1 has no per-route cost breakdown.
    const routes = recent
        .filter(
            (row) =>
                !row.is_rollup &&
                row.fallback_used &&
                official.has(row.model) &&
                row.provider !== "private",
        )
        .sort((a, b) => b.total_requests - a.total_requests)
        .slice(0, 3)
        .map((row) => `${row.model} → ${row.provider} (${row.total_requests})`);
    if (routes.length)
        text.push("Backup calls in the last 15 min (all balances)", ...routes);
    return {
        percent,
        title:
            percent === 100
                ? `${BADGE[color]} Quest backup budget exhausted`
                : `${BADGE[color]} Quest backup budget · ${percent}%`,
        text: text.join("\n"),
        color,
        ping: false,
    };
}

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
// sample), a Myceli-only hostname neither (users are fine), a 429 flood
// neither (the limits are holding), a lone small error
// burst neither, a burst of mostly D1 errors neither while the D1 card, which
// pinged for the same stall, is open; a stale job as STALE_JOBS says; every
// other alert does.
export function pings(incident, open = {}) {
    const { kind, info } = incident;
    if (["UPSTREAM_DOWN", "SIGNUP_BURST", "RATE_LIMIT_FLOOD"].includes(kind))
        return false;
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
    if (info.hold === "review" && info.release?.reason)
        return {
            status: "RELEASE NEEDS REVIEW",
            color: COLOR.SIGNUP_BURST,
            rows: [
                ["ERROR", info.release.reason],
                ["QUEST", "Retrying automatically"],
            ],
        };
    if (info.hold === "releasing" || info.hold === "review")
        return {
            status: "DOMAIN RELEASE PENDING",
            color: COLOR.SIGNUP_BURST,
            rows: [
                [
                    "QUEST",
                    info.hold === "review"
                        ? "Check release marker and hold start"
                        : "Clearing affected accounts",
                ],
            ],
        };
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
    if (kind === "SIGN_IN_FAILING")
        return info.providers.flatMap((p) => {
            const name = p.provider === "google" ? "Google" : "GitHub";
            const label = name.toUpperCase();
            const pct = (a, b) => Math.round((100 * a) / b);
            if (p.stage === "probe")
                return [
                    [label, "test sign-in failed 2x:"],
                    ["", p.error],
                ];
            if (p.stage === "provider")
                return [
                    [
                        label,
                        `${p.returned} of ${p.started} back 30m (${pct(p.returned, p.started)}%)`,
                    ],
                    ["", `${name} may be refusing sign-ins`],
                ];
            return [
                [
                    label,
                    `${p.completed} of ${p.returned} returns 30m (${pct(p.completed, p.returned)}%)`,
                ],
                ["", "back from provider, no session"],
                ...(p.rejected
                    ? [["", `${p.rejected} failed on the user's side`]]
                    : []),
            ];
        });
    if (kind === "ENTER_DOWN")
        return [
            ["WHY", `key check failing ${CONFIRM_CHECKS}x`],
            ["ERROR", info.error],
            ["", "API key validation affected"],
        ];
    if (kind === "SOURCE_DOWN")
        return [
            ["SOURCE", info.source],
            [
                "FAILED",
                info.stale
                    ? "no fresh probes for 15 minutes"
                    : `${CONFIRM_CHECKS} consecutive checks`,
            ],
            [
                "ACTION",
                info.stale
                    ? "Check Gen cron and KV"
                    : "Check credentials and data access",
            ],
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
    if (kind === "DUBBING_REVIEW")
        return [
            ...(info.paused ? [["PAUSED", "new dubs: length mismatch"]] : []),
            ...(info.cleanupFailed
                ? [["PRIVACY", "recording cleanup failed"]]
                : []),
            ...(info.events
                ? [["BILLING", `${info.events} unconfirmed usage events`]]
                : []),
        ];
    if (kind === "GPU_BACKUP")
        return [
            ["CHECK", "two failed probes in a row"],
            [
                "LAST",
                info.status
                    ? `HTTP ${info.status}`
                    : "no response or invalid config",
            ],
            ["", "check Vast port, TLS and GPU auth"],
        ];
    if (kind === "GPU_MISSING")
        return [
            ["ACTIVE", `${info.active} of ${info.expected} registered`],
            ["WHY", `below expected capacity ${CONFIRM_CHECKS}x`],
            ["", "image generation capacity reduced"],
        ];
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
            ["", "client errors not counted"],
        ];
    if (kind === "RATE_LIMIT_FLOOD")
        return [
            ["429S", `${info.refused} last 10m`],
            ["MOST", info.model],
            ["", `${info.modelRefused} of them`],
            ["CHECK", "Cloudflare Security Analytics"],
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

function cardFooter(incident) {
    if (incident.closedAt == null)
        return `### ⏱️ Open · detected <t:${unix(incident.openedAt)}:R>`;
    return `### ⏱️ Lasted ${duration(lasted(incident))}`;
}

const localTime = (at) => `<t:${unix(at)}:t>`;

// Provider retries may succeed. Only a failed final request is red.
function sampleSeverity(sample) {
    if (sample?.requests == null) return 0;
    if (sample.failures > 0) return 3;
    if (sample.routes?.some((r) => r.failures > 0)) return 2;
    return sample.requests > 0 ? 1 : 0;
}

export function sampleBadge(sample) {
    return ["⚪", "🟢", "🟡", "🔴"][sampleSeverity(sample)];
}

// Keep the most severe sample even when it leaves the rolling history.
export function worseSample(previous, sample) {
    if (!previous) return sample;
    const change = sampleSeverity(sample) - sampleSeverity(previous);
    if (change) return change > 0 ? sample : previous;
    const rateChange =
        sample.failures * previous.requests -
        previous.failures * sample.requests;
    if (rateChange) return rateChange > 0 ? sample : previous;
    return sample.failures > previous.failures ? sample : previous;
}

const tracksPeak = ({ kind }) =>
    kind === "MEMORY_EXCEEDED" || kind === "LOCKOUT";
const impact = (info) => info.kills ?? info.accounts.length;
// Overlapping checks report many of the same failures. Keep the highest
// observed count, never the sum of rolling windows.
function recordPeak(incident, at) {
    const { info, peak } = incident;
    if (info.kills && info.severe) incident.escalatedAt ??= at;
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
}

// A closing card states what the latest check established.
function closedStatus(incident) {
    const { kind, info } = incident;
    const color = GREEN;
    if (kind === "GPU_BACKUP")
        return {
            status: incident.disabled ? "BACKUP DISABLED" : "BACKUP RESTORED",
            rows: [
                [
                    "CHECK",
                    incident.disabled
                        ? "route removed"
                        : "authenticated probe passed",
                ],
            ],
            color: incident.disabled ? NEUTRAL : color,
        };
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
    const checks = {
        GEN_DOWN: "Gen responds to its health check",
        PUBLIC_DOWN: "public hostname responds",
        UPSTREAM_DOWN: "upstream hostname responds",
        ENTER_DOWN: "API key check responds",
        ENTER_THROTTLED: "API key check responds",
        ANALYTICS_DOWN: "model status data available",
        PLATFORM_DROP: "traffic alert threshold cleared",
        RATE_LIMIT_FLOOD: "429s back under the flood threshold",
        LEGACY_DOWN: "hourly traffic and reliability recovered",
        COMMUNITY_DOWN: "community cycle alert cleared",
        WATCH_DOWN: "monitor checks resumed",
        SIGN_IN_FAILING: "sign-ins complete again",
        SOURCE_DOWN: "Data access restored",
        DUBBING_REVIEW: info.paused
            ? "new purchases resumed"
            : info.events
              ? "no unconfirmed events left"
              : "recording cleanup recovered",
    };
    return { status: "RECOVERED", rows: [["CHECK", checks[kind]]], color };
}

// Panel layout for the remaining infrastructure checks and heartbeat.
// Mentions stay those of the opening post, so edits never change them.
export function renderCard(
    key,
    incident,
    { lines = [], checking = false } = {},
) {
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
    const parts = [panel(`${status.status}: ${subjectOf(key)}`, rows, color)];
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
