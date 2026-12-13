import { limit, recordRateLimitRefusal } from "@shared/rate-limit.ts";
import type { Context } from "hono";
import type { Env } from "../env.ts";

/** Charge an account's allowance only after the caller has the required scope. */
export function limitAccountAction<E extends Env>(
    c: Context<E>,
    action: string,
    userId: string,
) {
    return limit(c, "ACTION_RATE_LIMITER", `${action}:user:${userId}`, 60);
}

// The edge burst limit runs before auth. For these expensive operations, claim
// the account's exact cooldown across credentials and Cloudflare locations.
export async function claimActionCooldown<E extends Env>(
    c: Context<E>,
    userId: string,
    action:
        | "key-create"
        | "quest-check"
        | "community-models"
        | "community-test",
    seconds: number,
): Promise<boolean> {
    const { meta } =
        await c.env.DB.prepare(`INSERT INTO account_action_cooldown (user_id, action, next_at)
                  VALUES (?, ?, unixepoch('subsec') * 1000 + ?)
                  ON CONFLICT (user_id, action) DO UPDATE SET next_at = excluded.next_at
                  WHERE account_action_cooldown.next_at <= unixepoch('subsec') * 1000`)
            .bind(userId, action, seconds * 1000)
            .run();
    if (meta.changes !== 1)
        recordRateLimitRefusal(c, "ACCOUNT_ACTION_COOLDOWN");
    return meta.changes === 1;
}
