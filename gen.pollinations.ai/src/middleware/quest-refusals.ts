import type { ApiKeyAuthResult, ApiKeyRow } from "@shared/auth/api-key.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import type { Context } from "hono";
import type { AuthEnv } from "./auth.ts";

const TTL_MS = 5_000;
const GROUP_MS = 25;
const MAX_KEYS = 1_024;

type Lookup = Promise<ApiKeyRow>;
type RecentRefusal = { until: number; eligible: boolean; group?: Lookup };
const byDatabase = new WeakMap<D1Database, Map<string, RecentRefusal>>();

/** A refusal only groups concurrent retries. Every group's D1 read starts after
 * all its callers arrived, so even the first request after a top-up sees it. */
export async function readQuestRetry(
    c: Context<AuthEnv>,
    key: string,
    read: () => Lookup,
): Lookup {
    const recent = byDatabase.get(c.env.DB);
    const entry = recent?.get(key);
    if (!recent || !entry) return read();
    if (entry.until <= Date.now()) {
        recent.delete(key);
        return read();
    }
    if (!entry.eligible) return read();
    if (!entry.group) {
        entry.group = (async () => {
            await scheduler.wait(GROUP_MS);
            entry.group = undefined;
            return read();
        })();
        // Keep the group's read alive if the first caller disconnects.
        c.executionCtx.waitUntil(entry.group.catch(() => undefined));
    }
    return structuredClone(await entry.group);
}

export function rememberQuestRefusal(
    key: string,
    auth: ApiKeyAuthResult | null,
    c: Context<AuthEnv>,
): void {
    let recent = byDatabase.get(c.env.DB);
    const user = auth?.user;
    if (
        !auth?.apiKey ||
        auth.agentRun ||
        auth.apiKey.metadata?.createdVia === "x402" ||
        user?.questPollenRestricted !== true ||
        user.autoTopUpEnabled !== false ||
        user.lastPackPollen !== null ||
        user.stripeCustomerId !== null ||
        (user.packBalance ?? 0) > 0
    ) {
        recent?.delete(key);
        return;
    }
    const error = c.var.error;
    if (
        !(error instanceof PaymentRequiredError) ||
        error.errorCode !== "QUEST_POLLEN_RESTRICTED" ||
        recent?.has(key)
    )
        return;

    if (!recent) {
        recent = new Map();
        byDatabase.set(c.env.DB, recent);
    }
    if (recent.size >= MAX_KEYS) {
        const oldest = recent.keys().next();
        if (!oldest.done) recent.delete(oldest.value);
    }
    const entry: RecentRefusal = {
        until: Date.now() + TTL_MS,
        eligible: false,
    };
    recent.set(key, entry);
    // A depleted balance is not purchase history. Check all credit ledgers,
    // including historical Polar buyers, once when enrolling a refused key.
    const check = c.env.DB.prepare(`
        SELECT 1 FROM user WHERE id = ?1 AND quest_pollen_restricted = 1
        AND auto_top_up_enabled = 0 AND last_pack_pollen IS NULL
        AND stripe_customer_id IS NULL AND COALESCE(pack_balance, 0) <= 0
        AND NOT EXISTS (SELECT 1 FROM stripe_checkout_credits WHERE user_id = ?1)
        AND NOT EXISTS (SELECT 1 FROM polar_checkout_credits WHERE user_id = ?1)
        AND NOT EXISTS (SELECT 1 FROM stripe_auto_top_up_attempt
            INDEXED BY idx_stripe_auto_top_up_attempt_user_id
            WHERE user_id = ?1 AND status = 'paid')`)
        .bind(user.id)
        .first();
    c.executionCtx.waitUntil(
        check
            .then((row) => {
                entry.eligible = row !== null;
            })
            .catch(() => undefined),
    );
}
