import { DurableObject } from "cloudflare:workers";
import * as holdLimits from "../../../../shared/billing/hold-limits.ts";
import {
    gpuBackupKey,
    readGpuServers,
} from "../../../../shared/gpu-registry.ts";
import {
    AGENT_DAILY_LIMIT,
    answerFormat,
    brief,
    COMMUNITY_PROMPT,
    decision,
    filteredModels,
    incidents,
    listingChanges,
    noSuccessWarnings,
    QUIET_MS,
    reported,
    servedStreaks,
    WINDOW_MINUTES,
} from "./community.js";
import { compactCard } from "./compact.js";
import { auditD1 } from "./d1-audit.js";
import {
    discordIds,
    edit,
    exclusive,
    MAINTAINERS,
    payload,
    send,
    serial,
    withTimeout,
} from "./delivery.js";
import { appendIncidents, severity } from "./incident-log.js";
import {
    allow,
    ask,
    evidence,
    investigates,
    pipe,
    toolsFor,
} from "./investigate.js";
import {
    checkRecurrence,
    measureModel,
    retirementReason,
} from "./model-samples.js";
import { dueProbes, FORGET_MS, pool, probe, recordProbe } from "./probes.js";
import {
    holdDomains,
    sweepDomains,
    trackDomainHolds,
} from "./quest-restrictions.js";
import {
    COMMUNITY_FAILURES,
    COMMUNITY_STUCK_MS,
    communityDown,
    conditions,
    d1Health,
    dailyDigest,
    duration,
    GEN_HEARTBEATS,
    GPU_POOLS,
    gpuBackupAlerts,
    gpuPoolsMissing,
    groupDatabase,
    HOLD_TTL_SECONDS,
    incidentKey,
    jobsStale,
    lasted,
    legacyDown,
    lineColor,
    lockedOut,
    MEMORY_WORKERS,
    memoryKills,
    modelOf,
    paymentsFailing,
    pings,
    questBackupAlert,
    recordSignInProbes,
    STALE_JOBS,
    STRANDED_HOLD_SECONDS,
    signInFailing,
    signInProbeError,
    signInProbeFailures,
    step,
    waiting,
} from "./rules.js";

const PUBLIC = "https://gen.pollinations.ai";
const UPSTREAM = "https://gen.myceli.ai";
// A change gets a new AI line at most this often, and a card at most this
// many lines: the opening one, a few changes, and the closing one.
const NOTE_EVERY_MS = 30 * 60 * 1000;
const MAX_LINES = 4;
// A closed card's last edit is retried each check for this long; after that
// its message is likely gone.
const FINAL_RETRY_MS = 24 * 60 * 60 * 1000;
// The legacy bridges' last full UTC hour changes on the hour; it is read
// once an hour, this long after it, when Tinybird has that hour in full.
const HOUR_MS = 60 * 60 * 1000;
const LEGACY_READ_DELAY_MS = 5 * 60 * 1000;
const DAY_SECONDS = 86_400;
// The community agent runs this often, like the retired monitor's
// half-hourly cycle, and its probes run at most this many at a time.
const CYCLE_MS = 30 * 60 * 1000;
const PROBE_POOL = 4;
// Its answer is two short posts, after its reasoning.
const AGENT_MAX_TOKENS = 6000;
// Community listing changes are given to it once a day, from 12:00 UTC: a
// check's listings day is its UTC date 12 hours earlier.
const LISTINGS_DAY_STARTS_MS = 12 * 60 * 60 * 1000;

// Cloudflare's Workers invocation analytics for this account, read for the
// last 30 minutes with an Account Analytics Read token.
const CLOUDFLARE_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const CLOUDFLARE_ACCOUNT = "b6ec751c0862027ba269faf7029b2501";
const MEMORY_WINDOW_MS = 30 * 60 * 1000;
// One account's holds aged 10 to 20 minutes (STRANDED_HOLD_SECONDS to
// HOLD_TTL_SECONDS), still counting towards its limit: a lookup on
// wallet_hold_user_created.
const STRANDED_HOLDS_SQL = `SELECT COUNT(*) AS holds, MIN(created_at) AS oldest
    FROM wallet_hold
    WHERE user_id = ? AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
        AND created_at <= unixepoch() - ${STRANDED_HOLD_SECONDS}`;
// Production D1 lookups per run; see lockouts().
const LOCKOUT_READS = 5;

const getJson = (url) =>
    withTimeout(20_000, async (signal) => {
        const res = await fetch(url, { signal });
        if (!res.ok) throw new Error(`${url} -> ${res.status}`);
        return res.json();
    });

// Count long jobs when their outcome becomes known. Community probes use regular traffic by start time.
const statusRows = async (gen, minutes, scope = "window_by=end") =>
    (await getJson(`${gen}/models/status?minutes=${minutes}&${scope}`)).data;

// The weekly eval's runs, newest first (operations/monitoring/model-evals), published
// on the repository's `evals` branch; none when they can't be read, which
// tells nothing.
const EVALS_INDEX =
    "https://raw.githubusercontent.com/pollinations/pollinations/evals/data/index.json";
const evalRuns = () =>
    getJson(EVALS_INDEX)
        .then((index) => index.runs ?? [])
        .catch((error) => {
            console.error(`evals: ${error.message}`);
            return [];
        });

// Only the status matters; cancel the unread body to free it.
const isUp = (gen) =>
    withTimeout(20_000, async (signal) => {
        const res = await fetch(`${gen}/`, { signal });
        res.body?.cancel();
        return res.ok;
    }).catch(() => false);

// Enter reads the key from its database (D1) to answer, so this fails when
// API keys, sign-in and billing do. A 429 means the probe is being throttled.
// A refused credential (401/403) belongs to the community monitor.
const ENTER_KEY_CHECK = "https://enter.pollinations.ai/api/account/key";
const enterHealth = (key) =>
    withTimeout(20_000, async (signal) => {
        const res = await fetch(ENTER_KEY_CHECK, {
            signal,
            headers: { authorization: `Bearer ${key}` },
        });
        res.body?.cancel();
        if (res.status === 429)
            return { kind: "ENTER_THROTTLED", error: "HTTP 429" };
        return res.status < 500
            ? null
            : { kind: "ENTER_DOWN", error: `HTTP ${res.status}` };
    }).catch((error) => ({ kind: "ENTER_DOWN", error: error.message }));

// Starts a sign-in as the dashboard does and follows the provider's authorize
// URL without signing in: an error, null when sign-in works, or undefined
// when rate-limited, which tells nothing. Any other failure counts, a
// timeout too: only two in a row alert. The header keeps it out of the
// sign-in funnel the rules read.
const SIGN_IN_START = "https://enter.pollinations.ai/api/auth/sign-in/social";
const SIGN_IN_PROBE_MS = 5 * 60_000;
// Where each provider's authorize URL must point, so a wrong URL that
// answers 200 can't pass for a working sign-in.
const SIGN_IN_HOSTS = { github: "github.com", google: "accounts.google.com" };
const signInProbe = (provider) =>
    withTimeout(20_000, async (signal) => {
        const start = await fetch(SIGN_IN_START, {
            method: "POST",
            signal,
            headers: {
                "Content-Type": "application/json",
                Origin: "https://enter.pollinations.ai",
                "X-Infra-Watch-Probe": "1",
            },
            body: JSON.stringify({ provider, callbackURL: "/account" }),
        });
        if (!start.ok) {
            start.body?.cancel();
            return start.status === 429
                ? undefined
                : `sign-in start HTTP ${start.status}`;
        }
        const { url } = await start.json().catch(() => ({}));
        if (URL.parse(url)?.hostname !== SIGN_IN_HOSTS[provider])
            return "no valid provider URL";
        const res = await fetch(url, { signal, redirect: "manual" });
        res.body?.cancel();
        return signInProbeError(
            provider,
            res.status,
            res.headers.get("location"),
            url,
        );
    }).catch((error) => `sign-in probe: ${error.message}`);

// Include title-only changes when deciding whether to edit a posted card.
const cardText = ({ title, text }) => (title ? `${title}\n${text}` : text);

const show = (label, body) => {
    if (!body.embeds.length) return console.log(`[${label}] ${body.content}`);
    console.log(
        `[${label}] ${body.content} color=#${body.embeds[0].color?.toString(16)}\n${cardText({ title: body.embeds[0].title, text: body.embeds[0].description })}`,
    );
};

// Local `npm run dev` sets DRY_RUN=1; anywhere else a missing webhook is an
// error, never a silent dry run. Posts to the infra-watch channel, or the
// community channel with COMMUNITY_WEBHOOK_URL, pinging owners by the
// Discord accounts they `linked` on Enter first. Returns the saved message.
async function post(env, message, webhook = "DISCORD_WEBHOOK_URL", linked) {
    const body = payload(
        message,
        MAINTAINERS,
        discordIds(env.OWNER_DISCORD_IDS, linked),
    );
    if (env.DRY_RUN === "1") {
        show(`dry-run ${webhook}`, body);
        return { id: "dry-run" };
    }
    if (!env[webhook]) throw new Error(`${webhook} missing`);
    return send(env[webhook], body);
}

async function update(env, id, message) {
    const body = payload(message, MAINTAINERS);
    if (env.DRY_RUN === "1") {
        show("dry-run edit", body);
        return true;
    }
    return edit(env.DISCORD_WEBHOOK_URL, id, body);
}

async function remove(env, id) {
    if (env.DRY_RUN === "1") return true;
    return edit(env.DISCORD_WEBHOOK_URL, id, null);
}

// One instance holds all incidents. A check awaits network calls, so the
// next cron could interleave with it: `once` skips a check while one runs.
export class Watch extends DurableObject {
    once = exclusive();
    // AI lines are written here, outside `once`: a slow model call never
    // delays the next check.
    background = serial();
    // Every card write goes through one queue, in order, so a slow AI edit
    // can never land after a card's closing edit.
    writes = serial();
    // The community cycle in flight, if any: a check never waits for it.
    cycle = null;

    async lastCheck() {
        return (await this.ctx.storage.get("checkedAt")) ?? null;
    }

    async check() {
        return (await this.once(() => this.run())) ?? { skipped: true };
    }

    // A card's AI lines, kept apart from the incident so the check and a
    // background AI call never overwrite each other, and keyed by the card so
    // a late line can never reach a newer incident's card. A closed card's
    // record also holds its closed incident, which marks the card closed,
    // until its last edit lands and the check that closed it is saved.
    async record(id) {
        return (
            (await this.ctx.storage.get(`lines:${id}`)) ?? {
                lines: [],
                pending: false,
            }
        );
    }

    // One-time retirement of the old in-app review queue. Failed Discord
    // edits stay in storage for retry, apart from the operational alerts.
    async retireReviews(saved, records) {
        const retry = {};
        let complete = true;
        const retire = (id) =>
            this.writes(() =>
                update(this.env, id, {
                    text: "REVIEW CLOSED: account checks now go through hello@pollinations.ai. Quest spending restrictions are managed on the account.",
                    color: 0x639922,
                    ping: false,
                }),
            );
        for (const [key, incident] of Object.entries(saved.open ?? {})) {
            if (incident.kind !== "REVIEW") continue;
            if (incident.messageId && !(await retire(incident.messageId))) {
                retry[key] = incident;
                complete = false;
            } else if (incident.messageId)
                await this.ctx.storage.delete(`lines:${incident.messageId}`);
            records.delete(`lines:${incident.messageId}`);
            delete saved.open[key];
        }
        for (const [name, record] of records) {
            if (record.closed?.incident.kind !== "REVIEW") continue;
            if (await retire(name.slice("lines:".length)))
                await this.ctx.storage.delete(name);
            else complete = false;
            records.delete(name);
        }
        for (const key of Object.keys(saved.unposted ?? {}))
            if (key.startsWith("review:")) delete saved.unposted[key];
        return { retry, complete };
    }

    async run() {
        const now = Date.now();
        const events = [];
        const timestamp = Math.floor(now / 1000);
        const saved = (await this.ctx.storage.get("state")) ?? {};
        let found;
        // Sign-up bursts per email domain; null when the read failed, so
        // their open cards are left as they are.
        let signups = [];
        // The legacy bridges' last reading; null when none could be read.
        let legacy = [];
        let data = { recent: [], last10: [], last60: [], official: new Set() };
        // gen's public catalog; null when it couldn't be read.
        let publicModels = null;
        const [
            pub,
            up,
            enter,
            early,
            d1,
            freshness,
            payments,
            gpuPools,
            backups,
            signIn,
            signInProbes,
            memory,
            { rows: lockouts, source: lockoutSource },
        ] = await Promise.all([
            isUp(PUBLIC),
            isUp(UPSTREAM),
            enterHealth(this.env.COMMUNITY_PROBE_KEY),
            // Requests that failed before any model was known, per
            // minute over the last 30 minutes.
            this.tinybird("infra_watch_early_errors"),
            this.tinybird("infra_watch_d1"),
            this.freshness(now),
            this.tinybird("infra_watch_payments"),
            this.gpuPools(),
            this.env.GEN_KV.get(gpuBackupKey("production"), "json").catch(
                () => null,
            ),
            // GitHub and Google sign-ins over the last 30 minutes.
            this.tinybird("infra_watch_sign_in"),
            this.signInProbes(now),
            this.memory(now),
            this.lockouts(saved.open?.lockout?.info.accounts),
            auditD1(
                CLOUDFLARE_ACCOUNT,
                this.env,
                this.ctx.storage,
                now,
                async (title, text, count = 0) => {
                    const receipt = await this.writes(() =>
                        post(this.env, {
                            title,
                            text,
                            color: 0xe24b4a,
                            ping: true,
                        }),
                    );
                    if (receipt?.id)
                        events.push({
                            timestamp,
                            incident_id: receipt.id,
                            event: "alert",
                            kind: count ? "D1_ACCESS" : "D1_AUDIT_UNAVAILABLE",
                            severity: "critical",
                            audit_events: count,
                        });
                    return receipt;
                },
            ).catch(() => console.error("D1 audit check failed")),
        ]);
        const hosts = { public: pub, upstream: up };
        // Read data through whichever hostname answers, public first.
        const gen = pub ? PUBLIC : UPSTREAM;
        if (!pub && !up) found = conditions({ hosts });
        else
            try {
                const [r15, r10, r60, catalog] = await Promise.all([
                    statusRows(gen, 15),
                    statusRows(gen, 10),
                    statusRows(gen, 60),
                    getJson(`${gen}/models?reliability=all`),
                ]);
                const models = Array.isArray(catalog) ? catalog : catalog.data;
                const official = new Set(
                    models.filter((m) => !m.community).map((m) => m.name),
                );
                publicModels = models;
                data = { recent: r15, last10: r10, last60: r60, official };
                [signups, legacy] = await Promise.all([
                    this.signups(now),
                    this.legacy(now),
                ]);
                found = conditions({
                    ...data,
                    hosts,
                    signups: signups ?? [],
                });
            } catch (error) {
                console.error(`check failed: ${error.message}`);
                found = conditions({ hosts, analyticsDown: true });
            }
        // Enter, early errors, analytics feeds, payments, GPU pools and
        // sign-ins have independent checks, so they are judged whatever gen
        // does.
        if (enter) found.enter = enter;
        const database = d1Health(d1);
        if (database) Object.assign(found, database);
        if (freshness) Object.assign(found, jobsStale(freshness));
        if (payments) Object.assign(found, paymentsFailing(payments));
        if (gpuPools) Object.assign(found, gpuPoolsMissing(gpuPools));
        if (signIn || Object.keys(signInProbes).length)
            Object.assign(found, signInFailing(signIn ?? [], signInProbes));
        if (memory) Object.assign(found, memoryKills(memory));
        else
            found.memoryFeed = {
                kind: "SOURCE_DOWN",
                source: "Cloudflare Workers analytics",
            };
        if (lockouts) Object.assign(found, lockedOut(lockouts));
        else {
            found.holdsFeed = { kind: "SOURCE_DOWN", source: lockoutSource };
            if (found.analytics && lockoutSource === "Tinybird")
                found.analytics.lockoutsPaused = true;
        }

        const sweeps = await sweepDomains(
            this.env.DB,
            this.env.SETUP_HOLDS,
            this.ctx.storage,
            now,
        );
        for (const info of Object.values(found))
            if (info.kind === "SIGNUP_BURST")
                info.sweepPending = sweeps[info.domain]?.followup === true;

        // A card closed by a check whose state save then failed: its record
        // says closed while the saved state still has it open. The record
        // wins, so a new failure opens a new card instead of editing this one.
        const records = await this.ctx.storage.list({ prefix: "lines:" });
        const retiredReviews = saved.reviewsRetired
            ? { retry: {}, complete: true }
            : await this.retireReviews(saved, records);
        const open = { ...saved.open };
        const recoveredModels = { ...saved.recoveredModels };
        for (const [name, record] of records) {
            const key = record.closed?.key;
            if (key && open[key]?.messageId === name.slice("lines:".length)) {
                if (modelOf(key) && !record.closed.incident.retired)
                    recoveredModels[key] = record.closed.incident.closedAt;
                delete open[key];
            }
        }
        // A legacy bridge's open card is judged against the medians it
        // started with.
        if (legacy) Object.assign(found, legacyDown(legacy, open));
        Object.assign(found, gpuBackupAlerts(backups, open, now));
        // The community cycle runs only with gen's catalog read; without it,
        // gen or analytics is down and that card says so.
        if (publicModels)
            Object.assign(
                found,
                communityDown(
                    await this.ctx.storage.get("community"),
                    now,
                    Boolean(this.cycle),
                ),
            );
        // Unknown sources keep their open cards. A sign-up card Discord
        // hasn't taken yet is retried until it has: its 24-hour window can
        // end first.
        const unknown = [
            signups === null && "signup:",
            legacy === null && "legacy:",
            early === null && "early",
            database === null && "d1",
            freshness === null && "stale:",
            payments === null && "payments",
            gpuPools === null && "gpu:",
            signIn === null && "signin",
            memory === null && "memory:",
            lockouts === null && "lockout",
        ].filter(Boolean);
        for (const [key, incident] of Object.entries(open))
            if (unknown.some((prefix) => key.startsWith(prefix)))
                found[key] ??= incident.info;
        // A missing source has no recovery reading. Keep its existing stale
        // incident until that source supplies a fresh timestamp.
        for (const [key, incident] of Object.entries(open))
            if (
                key.startsWith("stale:") &&
                !freshness?.some((row) => row.source === incident.info.job)
            )
                found[key] ??= incident.info;
        const unposted = { ...saved.unposted };
        for (const [key, info] of Object.entries(unposted)) found[key] ??= info;
        if (publicModels && signups != null)
            await trackDomainHolds(
                this.env,
                open,
                found,
                unposted,
                sweeps,
                now,
            );
        // Primary-weak models are left to the daily post, never a card.
        for (const key of Object.keys(found))
            if (found[key].kind === "PRIMARY_WEAK") delete found[key];
        await this.questBackup(data, events, timestamp);
        // Anchor once at the first full UTC day. Restarts must not extend the trial.
        const questStart =
            saved.questStart ??
            Math.ceil(timestamp / DAY_SECONDS) * DAY_SECONDS;
        await this.daily(now, data.official, questStart);
        const tinybird = { tinybirdToken: this.env.TINYBIRD_TOKEN };
        for (const [key, since] of Object.entries(recoveredModels)) {
            if (now - since >= 15 * 60_000) {
                delete recoveredModels[key];
            } else if (found[key] && !open[key]) {
                delete found[key];
                try {
                    const fresh = await checkRecurrence(
                        modelOf(key),
                        since,
                        now,
                        tinybird,
                    );
                    if (fresh) found[key] = fresh;
                } catch (error) {
                    console.error(`model recurrence: ${error.message}`);
                }
            }
        }
        const covered = groupDatabase(found, open, d1, saved.coveredD1, early);
        const next = step({ ...saved, open }, found, now);
        const paymentClose = next.actions.find(
            (a) => a.key === "payments" && a.type === "close",
        );
        if (paymentClose) {
            const { info } = paymentClose.incident;
            const [row] = info.rows;
            // Auto top-up invoice credit and status=paid commit in one transaction.
            // Other alerts can simply age out, so their closing label stays generic.
            if (
                info.rows.length === 1 &&
                row.kind === "not_credited" &&
                row.ref?.startsWith("in_")
            ) {
                try {
                    info.credited = Boolean(
                        await this.env.DB.prepare(
                            "SELECT 1 FROM stripe_auto_top_up_attempt WHERE stripe_invoice_id = ? AND status = 'paid'",
                        )
                            .bind(row.ref)
                            .first(),
                    );
                } catch (error) {
                    console.error("Verifying invoice credit:", error.message);
                }
            }
        }
        let ai = await this.ctx.storage.get("ai");
        const reserve = () => {
            const reserved = allow(ai, now);
            if (!reserved) console.error("investigator: daily limit reached");
            else ai = reserved;
            return Boolean(reserved);
        };
        const notes = [];
        let failed = 0;

        // A closed card whose last edit failed, or whose closing line a
        // restart lost, is written again. Once written, its record goes when
        // the saved state no longer holds the card open: until then a late
        // AI line would take the card for open and edit it back.
        for (const [name, record] of records) {
            const id = name.slice("lines:".length);
            if (!record.closed) {
                // A card no open incident points to: moved to the bottom, or
                // posted by a check whose save failed. It goes, then its
                // lines; a failed delete is tried again next check.
                const kept = Object.values(open).some(
                    (i) => i.messageId === id,
                );
                if (!kept && (await this.writes(() => remove(this.env, id))))
                    await this.ctx.storage.delete(name);
                continue;
            }
            if (record.done) {
                if (saved.open?.[record.closed.key]?.messageId !== id)
                    await this.ctx.storage.delete(name);
            } else if (now - record.closed.incident.closedAt > FINAL_RETRY_MS) {
                await this.ctx.storage.delete(name);
            } else if (!waiting(record, now)) {
                if (!(await this.writes(() => this.finish(id)))) failed++;
            }
        }

        for (const action of next.actions) {
            const { key } = action;
            const model = modelOf(key);
            const incident = action.incident ?? next.state.open[key];
            const retired =
                model && retirementReason(model, data.official, publicModels);
            if (retired) {
                incident.retired = retired;
                incident.closedAt = now;
                delete next.state.open[key];
                action.type = "close";
            } else if (model) {
                if (action.type === "open")
                    incident.previousRecovery = recoveredModels[key];
                const closedAt = await measureModel(
                    incident,
                    model,
                    now,
                    tinybird,
                );
                if (closedAt != null) {
                    incident.closedAt = Math.max(incident.openedAt, closedAt);
                    recoveredModels[key] = closedAt;
                    delete next.state.open[key];
                    // The rolling alarm can already be over at its first sample.
                    // There is no open message to close in that case.
                    if (action.type === "open") continue;
                    action.type = "close";
                }
            }
            const investigate = investigates(key, incident.kind);
            if (action.type === "close") {
                if (incident.kind === "GPU_BACKUP")
                    incident.disabled = !backups?.routes[incident.info.host];
                if (incident.kind === "GPU_MISSING")
                    incident.activeAtClose =
                        gpuPools?.[incident.info.pool]?.length;
                const id = incident.messageId;
                const closing = !retired && investigate && reserve();
                // With a closing line to come, the card closes with
                // "checking why…" now and gets its last edit from the note.
                const delivered = await this.writes(async () => {
                    const { lines } = await this.record(id);
                    await this.ctx.storage.put(`lines:${id}`, {
                        lines,
                        pending: closing,
                        pendingAt: now,
                        closed: { key, incident },
                    });
                    if (!closing) return this.finish(id);
                    const card = compactCard(key, incident, {
                        lines,
                        checking: true,
                    });
                    return update(this.env, id, card);
                });
                if (!delivered) failed++;
                events.push({
                    timestamp: Math.floor(incident.closedAt / 1000),
                    incident_id: id,
                    event: retired ? "retired" : "recovered",
                    kind: incident.kind,
                    key: incidentKey(key),
                    severity: "resolved",
                    duration_seconds: Math.round(lasted(incident) / 1000),
                });
                if (closing) notes.push({ key, id, moment: "closed" });
                continue;
            }

            if (action.type === "open") {
                incident.pinged = pings(incident, next.state.open);
                const checking = investigate && reserve();
                const card = compactCard(key, incident, { checking, now });
                const saved = await this.writes(() => post(this.env, card));
                if (!saved?.id) {
                    // Not posted, or no readable receipt to edit it by: the
                    // incident opens again next check.
                    failed++;
                    delete next.state.open[key];
                    if (key.startsWith("signup:"))
                        unposted[key] = incident.info;
                    continue;
                }
                delete unposted[key];
                if (key === "early" || incident.kind === "SIGNUP_BURST")
                    incident.channelId = saved.channel_id;
                if (investigate) {
                    incident.noted = { kind: incident.kind };
                    incident.notedAt = now;
                }
                Object.assign(incident, {
                    messageId: saved.id,
                    text: cardText(card),
                    severity: severity[card.color],
                });
                events.push({
                    timestamp,
                    incident_id: saved.id,
                    event: "opened",
                    kind: incident.kind,
                    key: incidentKey(key),
                    severity: incident.severity,
                });
                await this.ctx.storage.put(`lines:${saved.id}`, {
                    lines: [],
                    pending: checking,
                    pendingAt: now,
                });
                if (checking)
                    notes.push({
                        key,
                        id: saved.id,
                        moment: "open",
                        info: incident.info,
                    });
                continue;
            }

            // Edits don't ping. Retry the mention until Discord accepts it.
            const release =
                incident.kind === "SIGNUP_BURST" &&
                incident.info.hold === "review" &&
                incident.info.release;
            if (incident.notifyD1 || (release && !release.notified)) {
                const notice = release
                    ? `Signup release needs review for ${incident.info.domain}.`
                    : "D1 pressure confirmed.";
                const link = incident.channelId
                    ? ` <https://discord.com/channels/885844321461485618/${incident.channelId}/${incident.messageId}>`
                    : "";
                const sent = await this.writes(() =>
                    post(this.env, {
                        ping: true,
                        notice: `${notice}${link}`,
                    }),
                );
                if (!sent) failed++;
                else if (release) release.notified = true;
                else delete incident.notifyD1;
            }

            // Only a confirmed status change can add an investigation line.
            const id = incident.messageId;
            const options = { now };
            if (investigate) {
                const record = await this.record(id);
                const pending = waiting(record, now);
                const previous = incident.noted.kind;
                const due =
                    previous !== incident.kind &&
                    !pending &&
                    now - incident.notedAt >= NOTE_EVERY_MS &&
                    record.lines.length < MAX_LINES - 1 &&
                    reserve();
                if (due) {
                    incident.noted = { kind: incident.kind };
                    incident.notedAt = now;
                    await this.ctx.storage.put(`lines:${id}`, {
                        ...record,
                        pending: true,
                        pendingAt: now,
                    });
                    notes.push({
                        key,
                        id,
                        moment: "change",
                        reason: `status changed from ${previous} to ${incident.kind}`,
                        info: incident.info,
                    });
                }
                options.lines = record.lines;
                options.checking = pending || due;
            }
            const card = compactCard(key, incident, options);
            const level = severity[card.color];
            if (incident.severity && incident.severity !== level)
                events.push({
                    timestamp,
                    incident_id: id,
                    event: "severity_changed",
                    kind: incident.kind,
                    key: incidentKey(key),
                    severity: level,
                });
            incident.severity = level;
            if (cardText(card) !== incident.text) {
                if (await this.writes(() => update(this.env, id, card)))
                    incident.text = cardText(card);
                else failed++;
            }
        }

        // A failed post must leave the matching burst eligible for retry.
        next.state.coveredD1 =
            found.d1 && !next.state.open.d1 ? (saved.coveredD1 ?? []) : covered;
        if (notes.length) await this.ctx.storage.put("ai", ai);
        await this.ctx.storage.put("state", {
            ...next.state,
            questStart,
            recoveredModels,
            open: { ...next.state.open, ...retiredReviews.retry },
            reviewsRetired: retiredReviews.complete,
            unposted,
        });
        const token = this.env.TINYBIRD_INFRA_WATCH_APPEND_TOKEN;
        if (token && events.length && this.env.DRY_RUN !== "1")
            this.ctx.waitUntil(appendIncidents(token, events));
        if (publicModels)
            this.cycle ??= this.community(gen, publicModels, now)
                .catch(async (error) => {
                    console.error(`community: ${error.message}`);
                    // Failed cycles in a row, with the last cause, for
                    // communityDown (rules.js). One that was stuck counts as
                    // enough failures to keep its card open until a cycle
                    // works.
                    const state = await this.ctx.storage.get("community");
                    const stuck =
                        Date.now() - (state?.at ?? 0) >= COMMUNITY_STUCK_MS;
                    if (state)
                        await this.ctx.storage.put("community", {
                            ...state,
                            failures: Math.max(
                                (state.failures ?? 0) + 1,
                                stuck ? COMMUNITY_FAILURES : 0,
                            ),
                            error: error.message,
                        });
                })
                .finally(() => {
                    this.cycle = null;
                });
        // A completed check: what /health reports to the outside heartbeat.
        await this.ctx.storage.put("checkedAt", now);
        for (const note of notes) this.background(() => this.note(note, data));
        if (failed)
            console.error(`${failed} Discord write(s) failed; retrying`);
        return {
            found: Object.keys(found),
            open: Object.keys(next.state.open),
            actions: next.actions.map((a) => `${a.type} ${a.key}`),
            failed,
        };
    }

    // A Tinybird pipe's rows, read every check; null when the read failed.
    async tinybird(name, params = {}) {
        try {
            return await pipe(name, params, {
                tinybirdToken: this.env.TINYBIRD_TOKEN,
                fetchImpl: fetch,
            });
        } catch (error) {
            console.error(`${name}: ${error.message}`);
            return null;
        }
    }

    async questBackup(data, events, timestamp) {
        try {
            const row = await this.env.DB.prepare(
                "SELECT day, amount FROM quest_backup_spend WHERE day = date('now')",
            ).first();
            if (!row) return;
            const last = await this.ctx.storage.get("questBackup");
            const sent = last?.day === row.day ? last.percent : 0;
            const card = questBackupAlert(row.amount, sent, data, holdLimits);
            if (!card) return;
            const receipt = await this.writes(() => post(this.env, card));
            if (!receipt) return;
            await this.ctx.storage.put("questBackup", {
                day: row.day,
                percent: card.percent,
            });
            if (receipt.id)
                events.push({
                    timestamp,
                    incident_id: receipt.id,
                    event: "alert",
                    kind: "QUEST_BACKUP_BUDGET",
                    severity: severity[card.color],
                });
        } catch (error) {
            console.error(`Quest backup budget: ${error.message}`);
        }
    }

    // Read the completed UTC day at 01:00 UTC, once its late attempts have
    // arrived and the catalog is available. If Tinybird fails, retry the same
    // day. Once built, keep the card until Discord accepts it.
    async daily(now, official, questStart) {
        const today = new Date(now - HOUR_MS).toISOString().slice(0, 10);
        let daily = await this.ctx.storage.get("daily");
        try {
            if (daily?.card) {
                if (!(await this.writes(() => post(this.env, daily.card))))
                    throw new Error("post failed");
                daily = { day: daily.day };
                await this.ctx.storage.put("daily", daily);
            }
            // `>=`: a day stored by a Watch without the 01:00 shift is not built twice.
            if (daily?.day >= today || !official.size) return;
            let card;
            if (daily) {
                const day_start = Date.parse(`${daily.day}T00:00:00Z`) / 1000;
                const models = await pipe(
                    "infra_watch_daily_models",
                    { day_start },
                    {
                        tinybirdToken: this.env.TINYBIRD_TOKEN,
                        fetchImpl: fetch,
                    },
                );
                // A failed observation shows as unavailable in the normal digest.
                // Never pass these rows to the signup holds or incident rules.
                const trialDay = (day_start - questStart) / DAY_SECONDS;
                let observation;
                if (trialDay >= 0 && trialDay < 14) {
                    observation = {
                        day: trialDay + 1,
                        rows: await this.tinybird(
                            "infra_watch_quest_observations",
                            { day_start },
                        ),
                    };
                }
                card = dailyDigest(models, official, daily.day, observation);
            }
            await this.ctx.storage.put(
                "daily",
                card ? { day: today, card } : { day: today },
            );
            if (card && (await this.writes(() => post(this.env, card))))
                await this.ctx.storage.put("daily", { day: today });
        } catch (error) {
            console.error(`daily: ${error.message}`);
        }
    }

    // Invocations Cloudflare ended for exceeding memory, per minute, Worker
    // and version or Durable Object namespace; null when they couldn't be
    // read. A killed Worker reports nothing itself, so this is Cloudflare's
    // own count.
    async memory(now) {
        try {
            const token = this.env.CLOUDFLARE_ANALYTICS_TOKEN;
            if (!token) throw new Error("CLOUDFLARE_ANALYTICS_TOKEN missing");
            const filter = `limit: 1000, filter: {
                datetime_geq: "${new Date(now - MEMORY_WINDOW_MS).toISOString()}",
                status: "exceededMemory",
                scriptName_in: ${JSON.stringify(Object.keys(MEMORY_WORKERS))}
            }`;
            const query = `{ viewer { accounts(filter: { accountTag: "${CLOUDFLARE_ACCOUNT}" }) {
                workersInvocationsAdaptive(${filter}) {
                    sum { requests }
                    dimensions { datetimeMinute scriptName scriptVersion }
                }
                durableObjectsInvocationsAdaptiveGroups(${filter}) {
                    sum { requests }
                    dimensions { datetimeMinute namespaceId scriptName }
                }
            } } }`;
            const body = await withTimeout(20_000, async (signal) => {
                const res = await fetch(CLOUDFLARE_GRAPHQL, {
                    method: "POST",
                    signal,
                    headers: {
                        authorization: `Bearer ${token}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({ query }),
                });
                if (!res.ok) {
                    res.body?.cancel();
                    throw new Error(`HTTP ${res.status}`);
                }
                return res.json();
            });
            if (body.errors?.length) throw new Error(body.errors[0].message);
            const [account] = body.data.viewer.accounts;
            return [
                ...account.workersInvocationsAdaptive.map(
                    ({ sum, dimensions }) => ({
                        at: Date.parse(dimensions.datetimeMinute),
                        worker: dimensions.scriptName,
                        version: dimensions.scriptVersion,
                        kills: sum.requests,
                    }),
                ),
                // A Durable Object killed at the limit isn't counted with its
                // Worker's invocations.
                ...account.durableObjectsInvocationsAdaptiveGroups.map(
                    ({ sum, dimensions }) => ({
                        at: Date.parse(dimensions.datetimeMinute),
                        worker: dimensions.namespaceId,
                        script: dimensions.scriptName,
                        kills: sum.requests,
                    }),
                ),
            ];
        } catch (error) {
            console.error(`memory: ${error.message}`);
            return null;
        }
    }

    // The accounts refused at the paid request limit in the last 30 minutes,
    // plus accounts on the open card. An account can drop out of Tinybird's
    // top results while its holds still count, so check D1 before declaring a
    // quiet account recovered.
    // At most LOCKOUT_READS lookups a run: a crash can put many accounts on
    // the card just when D1 struggles. Card accounts not checked this run keep
    // their last reading and come first next run; one slot stays for new
    // accounts, taken in id order after the last one read (the top 10 change
    // between runs, so a position in them would skip accounts). Only a run
    // that read every waiting account can close the card; until then a card
    // whose accounts all read clear stays, its accounts marked `cleared` so
    // they aren't read again.
    async lockouts(previous = []) {
        const refused = await this.tinybird("infra_watch_request_limit");
        if (!refused) return { rows: null, source: "Tinybird" };
        const refusals = (id) =>
            refused.find((r) => r.user_id === id)?.refusals ?? null;
        const pending = previous.filter((a) => !a.cleared);
        const fresh = refused
            .filter((r) => !pending.some((a) => a.user_id === r.user_id))
            .sort((a, b) => a.user_id.localeCompare(b.user_id));
        const last = (await this.ctx.storage.get("lockoutTurn")) ?? "";
        const turn = Math.max(
            0,
            fresh.findIndex((r) => r.user_id.localeCompare(last) > 0),
        );
        const check = [
            ...pending.slice(0, LOCKOUT_READS - (fresh.length ? 1 : 0)),
            ...fresh.slice(turn),
            ...fresh.slice(0, turn),
        ].slice(0, LOCKOUT_READS);
        try {
            const rows = pending
                .filter((a) => !check.includes(a))
                .map((a) => ({ ...a, refusals: refusals(a.user_id) }));
            for (const { user_id } of check)
                rows.push({
                    user_id,
                    refusals: refusals(user_id),
                    ...(await this.env.DB.prepare(STRANDED_HOLDS_SQL)
                        .bind(user_id)
                        .first()),
                });
            const read = check.filter((r) => fresh.includes(r)).at(-1);
            if (read) await this.ctx.storage.put("lockoutTurn", read.user_id);
            // An account left unread may still be locked out.
            const unread = pending.length + fresh.length > check.length;
            if (unread && !lockedOut(rows).lockout)
                return { rows: previous.map((a) => ({ ...a, cleared: true })) };
            return { rows };
        } catch (error) {
            console.error(`lockouts: ${error.message}`);
            return { rows: null, source: "D1 wallet_hold lookup" };
        }
    }

    // Use the same live registry entries as Gen's image router. A failed
    // read is unknown, not evidence that a missing GPU has recovered.
    // Probes GitHub and Google sign-in every SIGN_IN_PROBE_MS and returns the
    // providers whose last two probes failed. Between probes, the saved
    // result stands.
    async signInProbes(now) {
        const saved = (await this.ctx.storage.get("signinProbe")) ?? {};
        if (now - (saved.at ?? 0) >= SIGN_IN_PROBE_MS - 30_000) {
            const [github, google] = await Promise.all(
                ["github", "google"].map(signInProbe),
            );
            saved.at = now;
            saved.providers = recordSignInProbes(saved.providers, {
                github,
                google,
            });
            await this.ctx.storage.put("signinProbe", saved);
        }
        return signInProbeFailures(saved.providers);
    }

    async gpuPools() {
        try {
            return Object.fromEntries(
                await Promise.all(
                    Object.keys(GPU_POOLS).map(async (pool) => [
                        pool,
                        await readGpuServers(
                            this.env.GEN_KV,
                            "production",
                            pool,
                        ),
                    ]),
                ),
            );
        } catch (error) {
            console.error(`GPU registry: ${error.message}`);
            return null;
        }
    }

    // How old each analytics feed's newest row is, from Tinybird, and each
    // gen cron's last finished run, from the heartbeat gen writes to its KV;
    // read every check, null when a read failed. A job that never wrote a
    // heartbeat is skipped.
    async freshness(now) {
        try {
            const name = "infra_watch_freshness";
            const limit = STALE_JOBS.d1_copy.maxSeconds;
            const [recent, ...beats] = await Promise.all([
                this.tinybird(name, { d1_seconds: limit }),
                ...GEN_HEARTBEATS.map((job) =>
                    this.env.GEN_KV.get(`heartbeat:${job}`),
                ),
            ]);
            // A short scan can prove freshness, but only the full scan can
            // tell us how stale the copy is. Never alert on the probe alone.
            const copy = recent?.find((row) => row.source === "d1_copy");
            let feeds = recent;
            if (!copy || copy.age_seconds > limit) {
                feeds =
                    (await this.tinybird(name)) ??
                    recent?.filter((row) => row.source !== "d1_copy");
            }
            if (!feeds) return null;
            return [
                ...feeds,
                ...GEN_HEARTBEATS.flatMap((job, i) =>
                    beats[i] === null
                        ? []
                        : [
                              {
                                  source: job,
                                  age_seconds: (now - Number(beats[i])) / 1000,
                              },
                          ],
                ),
            ];
        } catch (error) {
            console.error(`freshness: ${error.message}`);
            return null;
        }
    }

    // Each legacy bridge's row from Tinybird, read once an hour from 5
    // minutes past. Before then, between reads and when a read fails, the
    // last rows stand; null if none was ever read.
    async legacy(now) {
        const hour = Math.floor(now / HOUR_MS);
        const saved = await this.ctx.storage.get("legacy");
        if (saved?.hour === hour || now % HOUR_MS < LEGACY_READ_DELAY_MS)
            return saved?.rows ?? null;
        try {
            const rows = await pipe(
                "infra_watch_legacy",
                {},
                { tinybirdToken: this.env.TINYBIRD_TOKEN, fetchImpl: fetch },
            );
            await this.ctx.storage.put("legacy", { hour, rows });
            return rows;
        } catch (error) {
            console.error(`legacy: ${error.message}`);
            return saved?.rows ?? null;
        }
    }

    // Every half hour, the community monitor (community.js): code probes the
    // due models and finds the incidents worth telling, by Thomas's rules;
    // one AI call with COMMUNITY_AGENT_KEY words them. Each incident is its
    // own message, and only a delivered one starts its quiet periods:
    // anything else stays pending. A failure ends the cycle, logged where it
    // starts.
    async community(gen, catalog, now) {
        const state = (await this.ctx.storage.get("community")) ?? {};
        if (now - (state.at ?? 0) < CYCLE_MS) return;
        state.at = now;
        const listed = new Set(catalog.map((m) => m.name));
        // A model gone from the catalog keeps its backoff for a week, and so
        // does a failed probe: idle models are never probed again, so an
        // older failure would keep telling a broken stream or outage nobody
        // has seen since. A quiet period lasts a week at most.
        state.schedule = Object.fromEntries(
            Object.entries(state.schedule ?? {}).filter(
                ([name, s]) =>
                    (listed.has(name) && !s.failures) ||
                    now - s.lastAt < FORGET_MS,
            ),
        );
        state.quiet = Object.fromEntries(
            Object.entries(state.quiet ?? {}).filter(
                ([, at]) => now - at < QUIET_MS.fallback,
            ),
        );
        const save = () => this.ctx.storage.put("community", state);
        const done = () => {
            delete state.failures;
            delete state.error;
            return save();
        };
        await save();
        const key = this.env.COMMUNITY_PROBE_KEY;
        if (!key) throw new Error("COMMUNITY_PROBE_KEY missing");
        const rows = await statusRows(gen, WINDOW_MINUTES, "traffic=regular");
        const schedule = { ...state.schedule };
        const probes = await pool(
            dueProbes(catalog, rows, state.schedule, now),
            PROBE_POOL,
            async (model) => {
                const previous = state.schedule[model.name];
                const result = await probe(gen, key, model, previous);
                state.schedule[model.name] = recordProbe(previous, result);
                await save();
                if (!result.ok)
                    console.log(
                        `probe ${model.name}: ${result.status} ${result.requestId ?? ""}`,
                    );
                return result;
            },
        );
        // A 401 means our key is revoked: gen answers 502 for a model's own.
        // Every probe answering 402 means it is out of balance or over its
        // budget. Those probes don't count, so the models stay due and the
        // cycle fails until the key works.
        const revoked = probes.some((p) => p.status === 401);
        if (
            revoked ||
            (probes.length > 1 && probes.every((p) => p.status === 402))
        ) {
            state.schedule = schedule;
            await save();
            throw new Error(`probe key refused (${revoked ? 401 : 402})`);
        }

        const listings = await this.listingsToday(gen, catalog, now);
        const proxies = await this.proxyListings();
        state.served = servedStreaks(
            reported(probes, proxies),
            state.served,
            listed,
        );
        const { found, pending } = incidents({
            catalog,
            rows,
            schedule: state.schedule,
            quiet: state.quiet,
            pending: state.pending,
            served: state.served,
            listings: listings?.changes ?? null,
            evals: await evalRuns(),
            warnings: noSuccessWarnings(proxies),
            now,
        });
        state.pending = pending;
        await save();
        // A day with no listing changes to tell, or the first, only saves
        // the set.
        if (listings && !found.some((i) => i.kind === "listings"))
            await this.ctx.storage.put("listings", listings.saved);
        if (!found.length) return done();
        const agentKey = this.env.COMMUNITY_AGENT_KEY;
        if (!agentKey) throw new Error("COMMUNITY_AGENT_KEY missing");
        const budget = allow(state.ai, now, AGENT_DAILY_LIMIT);
        if (!budget) throw new Error("daily agent limit reached");
        state.ai = budget;
        await save();
        const plan = decision(
            await ask(
                agentKey,
                { incidents: found.map(brief) },
                {},
                {
                    system: COMMUNITY_PROMPT,
                    specs: [],
                    answer: (text) => text,
                    maxTokens: AGENT_MAX_TOKENS,
                    format: answerFormat(found),
                },
            ),
            found,
            now,
        );
        if (!plan) throw new Error("the agent gave no line for every incident");
        // A message Discord rejects stays pending and fails the cycle.
        const rejected = new Set();
        // The day's listing changes are done once every owner's card is.
        let listingCards = found.filter((i) => i.kind === "listings").length;
        const linked = plan.community.length ? await this.linkedDiscord() : [];
        for (const [messages, webhook, channel] of [
            [plan.community, "COMMUNITY_WEBHOOK_URL", "community"],
            [
                plan.maintainers.map((m) => ({ ...m, ping: true })),
                undefined,
                "maintainers",
            ],
        ])
            for (const message of messages) {
                const [incident] = message.incidents;
                if (!(await post(this.env, message, webhook, linked))) {
                    rejected.add(channel);
                    continue;
                }
                // After this cycle's probes, so a told probe is never newer.
                for (const k of incident.quiet) state.quiet[k] = Date.now();
                if (incident.kind === "listings" && !--listingCards)
                    await this.ctx.storage.put("listings", listings.saved);
                // A told mismatch needs a new check before it is due again,
                // and a told failure a new probe, however long it waits.
                if (incident.kind === "mismatch")
                    state.served[incident.model].streak = 1;
                if (incident.kind === "stream")
                    state.schedule[incident.model].told = true;
            }
        if (rejected.size) {
            await save();
            throw new Error(
                `Discord rejected a ${[...rejected].join(" and a ")} message`,
            );
        }
        await done();
    }

    // Every proxy listing, read once a cycle for both its upstream model
    // and Enter's no-success warning. Which models are public is gen's call:
    // probes only run on its public catalog, which also lists a queued
    // publication once it takes effect, while the stored row still says
    // private. A failed read is a skipped check: none.
    async proxyListings() {
        try {
            const { results } = await this.env.DB.prepare(
                `SELECT ce.id, 'community/' || u.github_username || '/' || ce.name AS model,
                    ce.upstream_model AS declared, ce.visibility, ce.pending_visibility,
                    ce.hidden_at, ce.hidden_reason, ce.hidden_by
                FROM community_endpoint ce JOIN user u ON ce.owner_user_id = u.id
                WHERE ce.type = 'proxy'`,
            ).all();
            return results;
        } catch (error) {
            console.error(`proxy listings: ${error.message}`);
            return [];
        }
    }

    // The Discord accounts publishers linked on Enter, as [GitHub username,
    // Discord id] pairs: from each endpoint to its owner by primary key, and
    // to the account through its user_id index. CROSS JOIN keeps that order;
    // with a plain JOIN, SQLite reads every account to find Discord's. A
    // failed read leaves OWNER_DISCORD_IDS alone.
    async linkedDiscord() {
        try {
            const { results } = await this.env.DB.prepare(
                `SELECT DISTINCT u.github_username AS owner, a.account_id AS id
                FROM community_endpoint ce CROSS JOIN user u ON u.id = ce.owner_user_id
                CROSS JOIN account a ON a.user_id = u.id AND a.provider_id = 'discord'
                WHERE u.github_username IS NOT NULL`,
            ).all();
            return results.map((r) => [r.owner, r.id]);
        } catch (error) {
            console.error(`linked discord: ${error.message}`);
            return [];
        }
    }

    // The day's community listing changes for the agent, once a day from
    // 12:00 UTC, with the filtered set to save once it has read them. The
    // first day only saves the set. Null when today's are done or can't be
    // judged yet. Until the set is saved, retries get the same changes, kept
    // as `pending` beside the set: a model filtered and listed again before
    // a retry is still told back the next day.
    async listingsToday(gen, catalog, now) {
        const day = new Date(now - LISTINGS_DAY_STARTS_MS)
            .toISOString()
            .slice(0, 10);
        const before = await this.ctx.storage.get("listings");
        if (before?.day === day) return null;
        if (before?.pending?.saved.day === day) return before.pending;
        const shown = await getJson(`${gen}/models?community=true`);
        const list = Array.isArray(shown) ? shown : shown.data;
        const filtered = filteredModels(catalog);
        if (!filtered) return null;
        const today = {
            changes: before && listingChanges(before.filtered, filtered, list),
            saved: { day, filtered: filtered.map((m) => m.name) },
        };
        if (before)
            await this.ctx.storage.put("listings", {
                ...before,
                pending: today,
            });
        return today;
    }

    // Sign-up bursts, each domain held at once; null if they couldn't be
    // read. A burst is 20 or more new accounts in 24 hours: the pipe counts
    // more than `limit`.
    async signups(now) {
        try {
            const rows = await pipe(
                "infra_watch_signups",
                { limit: 19 },
                { tinybirdToken: this.env.TINYBIRD_TOKEN, fetchImpl: fetch },
            );
            return await holdDomains(
                this.env.SETUP_HOLDS,
                this.ctx.storage,
                rows,
                now,
            );
        } catch (error) {
            console.error(`signups: ${error.message}`);
            return null;
        }
    }

    // A closed card's last edit, run inside the write queue. Once Discord has
    // it, the record is marked done; a later check deletes it.
    async finish(id) {
        const record = await this.record(id);
        if (!record.closed) return true;
        const { key, incident } = record.closed;
        const card = compactCard(key, incident, { lines: record.lines });
        if (!(await update(this.env, id, card))) return false;
        await this.ctx.storage.put(`lines:${id}`, { ...record, done: true });
        return true;
    }

    // Writes one AI line for a moment of an incident, then edits its card.
    // Without a line, "checking why…" just goes. The edit goes through the
    // write queue and only touches the card it was asked for: while open, or
    // by the closing line's last edit.
    async note({ key, id, moment, reason }, data) {
        const closing = moment === "closed";
        const record = await this.record(id);
        const incident = closing
            ? record.closed?.incident
            : (await this.ctx.storage.get("state"))?.open?.[key];
        if (incident?.messageId !== id) return;
        let text = null;
        try {
            const apiKey = this.env.POLLINATIONS_API_KEY;
            if (!apiKey) throw new Error("POLLINATIONS_API_KEY missing");
            const footprint = closing && { down: duration(lasted(incident)) };
            const tinybird = { tinybirdToken: this.env.TINYBIRD_TOKEN };
            const previous = record.lines.map((l) => l.text);
            text = await ask(
                apiKey,
                {
                    moment,
                    reason,
                    footprint,
                    previous,
                    ...evidence({ info: incident.info }, data),
                },
                toolsFor(data, tinybird),
            );
        } catch (error) {
            console.error(`investigator: ${error.message}`);
        }
        // The line keeps its colour from when the AI looked (green for the
        // closing line).
        const line = text && {
            at: Date.now(),
            text,
            color: lineColor(incident),
        };
        const done = await this.writes(async () => {
            const current = await this.record(id);
            const lines = line ? [...current.lines, line] : current.lines;
            if (current.closed) {
                // A closed card's lines wait for its last edit: written now
                // by the closing line, or by a later check if that fails.
                await this.ctx.storage.put(`lines:${id}`, {
                    ...current,
                    lines,
                    pending: closing ? false : current.pending,
                });
                return closing ? this.finish(id) : true;
            }
            const latest = (await this.ctx.storage.get("state"))?.open?.[key];
            if (latest?.messageId !== id) return true;
            await this.ctx.storage.put(`lines:${id}`, {
                lines,
                pending: false,
            });
            const card = compactCard(key, latest, { lines, now: Date.now() });
            return update(this.env, id, card);
        });
        if (!done) console.error("investigator: edit failed");
    }
}

const watch = (env) => env.WATCH.get(env.WATCH.idFromName("main"));

export default {
    async scheduled(_event, env) {
        await watch(env).check();
    },
    // GET /health: the last completed check, read by heartbeat.mjs from
    // outside Cloudflare. It never runs a check; local runs use
    // /__scheduled (wrangler dev --test-scheduled).
    async fetch(request, env) {
        if (new URL(request.url).pathname !== "/health")
            return new Response("not found", { status: 404 });
        return Response.json({ checkedAt: await watch(env).lastCheck() });
    },
};
