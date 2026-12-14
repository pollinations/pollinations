import { DurableObject } from "cloudflare:workers";

const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

/**
 * Free replies a network got on one UTC day: one SQLite-backed object per
 * network and day, which deletes itself a day after its first reply.
 */
export class DailyQuota extends DurableObject {
    /** Counts one free reply; false once `limit` were counted */
    async take(limit, retentionMs = DAY_MS) {
        const used = (await this.ctx.storage.get("used")) ?? 0;
        if (used >= limit) return false;
        await this.ctx.storage.put("used", used + 1);
        if (used === 0)
            await this.ctx.storage.setAlarm(Date.now() + retentionMs);
        return true;
    }

    /** Whether `limit` replies were counted, without counting one */
    async full(limit) {
        return ((await this.ctx.storage.get("used")) ?? 0) >= limit;
    }

    /** Gives back one reply counted by take() */
    async refund() {
        const used = (await this.ctx.storage.get("used")) ?? 0;
        if (used > 0) await this.ctx.storage.put("used", used - 1);
    }

    async alarm() {
        // As in IpSlot: before compat date 2026-02-24, deleteAll() alone keeps
        // the alarm's metadata table
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
    }
}

/** The next 00:00 UTC, when every network's quota starts again */
export function nextMidnight(now = Date.now()) {
    return Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
}

/**
 * The DailyQuota object of `ip`'s network on the UTC day of `at`. An IPv4
 * network is its /24: a farm got a fresh quota for each of the 253 addresses
 * of one /24 (Tinybird, Dec 2026). A slotKey() IPv6 /64 stays as it is.
 */
const quotaOf = (namespace, ip, at) =>
    namespace.getByName(
        `${new Date(at).toISOString().slice(0, 10)} ${ip.replace(/^(\d+\.\d+\.\d+)\.\d+$/, "$1.0/24")}`,
    );

/**
 * Counts one free reply for `ip` in the DAILY_QUOTA namespace, on the UTC day
 * of `at`, when the reply starts; false once it had `limit` that day. RPC
 * errors propagate.
 */
// No memo of a used-up quota: a refund can bring it back below the limit
export const takeQuota = (namespace, ip, limit, at) =>
    quotaOf(namespace, ip, at).take(limit);

/** Gives back the reply takeQuota counted for `ip` on the UTC day of `at` */
export const refundQuota = (namespace, ip, at) =>
    quotaOf(namespace, ip, at).refund();

/** Whether `ip` had `limit` free replies on the UTC day of `at` */
export const quotaFull = (namespace, ip, limit, at) =>
    quotaOf(namespace, ip, at).full(limit);

/** Counts all fresh Classic generations in one shared UTC-minute window. */
export const takeClassicMinute = (namespace, limit, at = Date.now()) =>
    namespace
        .getByName(`classic-minute:${Math.floor(at / MINUTE_MS)}`)
        .take(limit, MINUTE_MS);
