// KV is a domain-detection input. D1 owns account policy: null = not checked,
// 1 = restricted, 0 = explicitly cleared by a purchase or maintainer.
const literal = (value) => `'${value.replaceAll("'", "''")}'`;

// Enter treats any marker as an exemption. Require the exact maintainer
// instruction before changing existing accounts.
function holdStatus(marker) {
    if (marker == null) return "held";
    return marker === "released" ? "released" : "review";
}

function domainCondition(domain) {
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain))
        throw new Error("Invalid signup domain");
    return `(lower(email) LIKE '%@${domain}' OR lower(email) LIKE '%.${domain}')`;
}

// Only accounts made since the burst began (seconds): older accounts on the
// domain are left alone, and idx_user_created_at keeps the read to that window.
export function restrictionCandidatesSql(domain, since) {
    const condition = domainCondition(domain);
    if (!Number.isSafeInteger(since))
        throw new Error("Restriction sweeps require the burst start");
    return `SELECT id FROM user WHERE created_at >= ${since} AND quest_pollen_restricted IS NULL AND ${condition}`;
}

// Credit rows, never pack_balance, prove a purchase: earnings also enter it.
// A row with a payer is credit someone else bought for the user.
// Use the user index for top-ups; SQLite otherwise chooses the status index
// and walks every paid attempt for each candidate account.
export const PURCHASED_SQL = `EXISTS (SELECT 1 FROM stripe_checkout_credits p WHERE p.user_id = user.id AND p.payer_user_id IS NULL)
    OR EXISTS (SELECT 1 FROM stripe_auto_top_up_attempt p INDEXED BY idx_stripe_auto_top_up_attempt_user_id WHERE p.user_id = user.id AND p.status = 'paid')
    OR EXISTS (SELECT 1 FROM polar_checkout_credits p WHERE p.user_id = user.id)`;

// Shared with the one-time backfill. Recheck purchases and explicit clears in
// the write itself, because either can happen after the candidate read.
export function restrictionSql(userIds, approvedIds = []) {
    if (!userIds.length || userIds.length > 200)
        throw new Error("Restriction updates require 1–200 user IDs");
    const approved = userIds.filter((id) => approvedIds.includes(id));
    return `UPDATE user SET quest_pollen_restricted = CASE WHEN ${
        approved.length ? `id IN (${approved.map(literal).join(",")}) OR ` : ""
    }${PURCHASED_SQL} THEN 0 ELSE 1 END
        WHERE id IN (${userIds.map(literal).join(",")}) AND quest_pollen_restricted IS NULL`;
}

// Bound the signups examined, even if a hold is months old and few match.
// The timestamp index includes rowid, which breaks ties within a second.
const RELEASE_PAGE_SIZE = 500;
export async function releasePage(db, domain, cursor) {
    const condition = domainCondition(domain);
    const { results } = await db
        .prepare(
            `SELECT created_at, rowid,
            CASE WHEN quest_pollen_restricted = 1 AND ${condition} THEN id END AS target
         FROM user INDEXED BY idx_user_created_at
         WHERE (created_at, rowid) > (?, ?) AND created_at <= ?
         ORDER BY created_at, rowid LIMIT ${RELEASE_PAGE_SIZE}`,
        )
        .bind(cursor.since, cursor.rowid, cursor.until)
        .all();
    const ids = results
        .filter((row) => row.target)
        .map((row) => literal(row.target));
    if (ids.length)
        await db
            .prepare(
                `UPDATE user SET quest_pollen_restricted = 0
             WHERE id IN (${ids.join(",")}) AND quest_pollen_restricted = 1 AND ${condition}`,
            )
            .run();
    if (results.length < RELEASE_PAGE_SIZE) return null;
    const last = results.at(-1);
    return { since: last.created_at, rowid: last.rowid, until: cursor.until };
}

export async function restrictDomain(db, kv, domain, since) {
    const { results } = await db
        .prepare(restrictionCandidatesSql(domain, since))
        .all();
    for (let i = 0; i < results.length; i += 200) {
        const ids = results.slice(i, i + 200).map(({ id }) => id);
        const approved = [];
        for (let j = 0; j < ids.length; j += 100) {
            const decisions = await kv.get(
                ids.slice(j, j + 100).map((id) => `decision:${id}`),
            );
            for (const [key, value] of decisions)
                if (value === "approved")
                    approved.push(key.slice("decision:".length));
        }
        await db.prepare(restrictionSql(ids, approved)).run();
    }
}

// Save work before publishing a new hold, so a restart cannot lose the cohort
// sweep. Existing domains are covered by the backfill and Enter's signup hook.
// `since` is the first sign-up in the burst's 24-hour window, saved once so
// the follow-up, retries and a later release all cover the same accounts.
// Sign-up events are logged up to a few seconds after the account is created,
// so it starts a minute early to include the burst's first account.
export async function holdDomains(kv, storage, signups, now) {
    const pending = (await storage.get("quest-sweeps")) ?? {};
    const rows = [];
    for (const signup of signups) {
        const row = { ...signup, since: signup.since - 60 };
        const [hold, release] = await Promise.all([
            kv.get(`hold:${row.domain}`),
            kv.get(`release:${row.domain}`),
        ]);
        if (hold === null) {
            if (release === null && !pending[row.domain]) {
                pending[row.domain] = {
                    dueAt: now,
                    followup: true,
                    since: row.since,
                };
                await storage.put("quest-sweeps", pending);
            }
            await kv.put(`hold:${row.domain}`, "held");
        }
        rows.push({ ...row, hold: holdStatus(release) });
    }
    return rows;
}

// One sweep now and one after default KV cache propagation. Persisted work
// survives the 24-hour alert window; failures retry without hiding the alert.
export async function sweepDomains(db, kv, storage, now) {
    const pending = (await storage.get("quest-sweeps")) ?? {};
    for (const [domain, sweep] of Object.entries(pending)) {
        if (sweep.dueAt > now) continue;
        try {
            if ((await kv.get(`release:${domain}`)) !== null) {
                delete pending[domain];
            } else {
                if ((await kv.get(`hold:${domain}`)) === null)
                    await kv.put(`hold:${domain}`, "held");
                await restrictDomain(db, kv, domain, sweep.since);
                if (sweep.followup)
                    pending[domain] = {
                        ...sweep,
                        dueAt: now + 2 * 60_000,
                        followup: false,
                    };
                else delete pending[domain];
            }
            await storage.put("quest-sweeps", pending);
        } catch (error) {
            console.error(`quest sweep ${domain}: ${error.message}`);
        }
    }
    return pending;
}

// A burst leaving its 24-hour window does not lift its domain's hold.
// Observe the release markers of these still-open cards, in KV's 100-key batches.
export async function trackDomainHolds(
    { SETUP_HOLDS: kv, DB: db },
    open,
    found,
    unposted,
    sweeps,
    now,
) {
    const held = Object.entries(open).filter(
        ([key, incident]) =>
            incident.kind === "SIGNUP_BURST" &&
            !found[key] &&
            incident.info.hold !== "released",
    );
    for (let i = 0; i < held.length; i += 100) {
        const batch = held.slice(i, i + 100);
        let releases;
        try {
            releases = await kv.get(
                batch.map(([, { info }]) => `release:${info.domain}`),
            );
        } catch (error) {
            console.error("Reading signup holds:", error.message);
        }
        for (const [key, incident] of batch) {
            const { info } = incident;
            found[key] = {
                ...info,
                burstEnded: true,
                hold: releases
                    ? holdStatus(releases.get(`release:${info.domain}`))
                    : info.hold,
                sweepPending: sweeps[info.domain]?.followup === true,
            };
            // Only a confirmed release below can resume the previous cursor.
            if (releases) delete found[key].release;
        }
    }

    for (const [key, info] of Object.entries(found)) {
        if (info.kind !== "SIGNUP_BURST") continue;
        // Discord delivery can lag behind the rolling signup window.
        if (unposted[key]) info.since = unposted[key].since;
        if (info.hold !== "released") continue;
        const incident = open[key];
        const previous = incident?.info ?? unposted[key];
        delete found[key];
        // An existing KV exemption without a held incident authorizes no D1 work.
        if (!previous || previous.hold === "released") continue;

        const start = incident?.start ?? unposted[key];
        const since = start?.since;
        if (
            start?.domain !== info.domain ||
            !Number.isSafeInteger(since) ||
            since <= 0 ||
            since > now / 1000
        ) {
            found[key] = { ...info, hold: "review" };
            continue;
        }
        // Wait for KV propagation, then advance one page per check. A failed
        // write leaves the cursor on the same page in the saved incident.
        let cursor = previous.release ?? {
            since,
            rowid: 0,
            until: Math.floor(now / 1000) + 120,
        };
        if (now / 1000 >= cursor.until && !sweeps[info.domain]) {
            try {
                cursor = await releasePage(db, info.domain, cursor);
            } catch (error) {
                // Provider messages can contain SQL or account data.
                const reason = /overloaded/i.test(error?.message)
                    ? "D1 overloaded"
                    : /SQLITE_CONSTRAINT/.test(error?.message)
                      ? "D1 constraint failed"
                      : "D1 release failed";
                cursor = {
                    ...cursor,
                    failures: (cursor.failures ?? 0) + 1,
                    reason,
                };
                console.error(`quest release ${info.domain}: ${reason}`);
            }
        }
        if (cursor) {
            // A successful page returns a fresh cursor without failure state.
            const hold = cursor.failures >= 3 ? "review" : "releasing";
            found[key] = { ...info, hold, release: cursor };
        } else {
            if (incident) open[key] = { ...incident, info };
            delete unposted[key];
        }
    }
}
