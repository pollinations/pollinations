import { DurableObject } from "cloudflare:workers";

// Production Gen auth averaged 19–25 lookups/s in the quiet hours sampled on
// Dec 3–4. A one-second burst also bounds the initial load after an idle spell.
const LOOKUPS_PER_SECOND = 100;
const SLOT_MS = 1000 / LOOKUPS_PER_SECOND;
const BURST_MS = 1000;
const REFUSAL_LIMIT = 3;
const WINDOW_MS = 5000;

type Refusal = { count: number; until: number; probe: number | null };
export type Admission =
    | { allowed: true; probe: number | null }
    | { allowed: false; retryAfter: number; cooldownUntil?: number };

/** A single object per Gen environment owns the generation auth read budget. */
export class GenerationAuthAdmission extends DurableObject<CloudflareBindings> {
    private sweepAfter = 0;

    constructor(ctx: DurableObjectState, env: CloudflareBindings) {
        super(ctx, env);
        ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS refusal (
            credential TEXT PRIMARY KEY, count INTEGER NOT NULL,
            until INTEGER NOT NULL, probe INTEGER
        )`);
        ctx.storage.sql.exec(
            "CREATE INDEX IF NOT EXISTS refusal_until ON refusal(until)",
        );
    }

    private refusal(credential: string) {
        return this.ctx.storage.sql
            .exec<Refusal>(
                "SELECT count, until, probe FROM refusal WHERE credential = ?",
                credential,
            )
            .toArray()[0];
    }

    admit(credential: string): Admission {
        const now = Date.now();
        const { kv, sql } = this.ctx.storage;
        if (now >= this.sweepAfter) {
            // Quiet credentials can start fresh after a minute without a retry.
            sql.exec("DELETE FROM refusal WHERE until < ?", now - 60_000);
            this.sweepAfter = now + 60_000;
        }
        const state = this.refusal(credential);
        const cooling = state && state.count >= REFUSAL_LIMIT;
        if (cooling && now < state.until) {
            return {
                allowed: false,
                retryAfter: Math.ceil((state.until - now) / 1000),
                cooldownUntil: state.until,
            };
        }

        // Each read spends one slot. Independent credentials and colos share
        // the same clock. A rejected request never advances it.
        const next = Math.max(now, kv.get<number>("next") ?? now);
        if (next - now >= BURST_MS) return { allowed: false, retryAfter: 1 };
        kv.put("next", next + SLOT_MS);
        if (!cooling) return { allowed: true, probe: null };

        // Lease one fresh check. A lost response cannot strand the credential.
        sql.exec(
            "UPDATE refusal SET until = ?, probe = ? WHERE credential = ?",
            now + WINDOW_MS,
            now,
            credential,
        );
        return { allowed: true, probe: now };
    }

    finish(credential: string, probe: number | null, restricted: boolean) {
        const { sql } = this.ctx.storage;
        const now = Date.now();
        if (probe !== null) {
            // An older check may finish after another one has taken the lease.
            if (restricted) {
                sql.exec(
                    "UPDATE refusal SET until = ?, probe = NULL WHERE credential = ? AND probe = ?",
                    now + WINDOW_MS,
                    credential,
                    probe,
                );
            } else {
                sql.exec(
                    "DELETE FROM refusal WHERE credential = ? AND probe = ?",
                    credential,
                    probe,
                );
            }
            return;
        }
        if (!restricted) return;
        const state = this.refusal(credential);
        // Ignore pre-cooldown requests finishing late. They cannot extend it.
        if (state && state.count >= REFUSAL_LIMIT) return;
        const recent = state && state.until > now;
        const count = recent ? state.count + 1 : 1;
        const until =
            recent && count < REFUSAL_LIMIT ? state.until : now + WINDOW_MS;
        sql.exec(
            "INSERT OR REPLACE INTO refusal (credential, count, until, probe) VALUES (?, ?, ?, NULL)",
            credential,
            count,
            until,
        );
    }
}
