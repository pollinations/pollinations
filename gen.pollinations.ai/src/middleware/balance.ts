import type {
    BalanceCheckResult,
    UserBalance,
} from "@shared/billing/balance.ts";
import { getFundedUserBalance } from "@shared/billing/internal-automation.ts";
import { drizzle } from "drizzle-orm/d1";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { FallbackCandidate } from "@/fallback.ts";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import { EMPTY_BALANCE_SECONDS } from "@/utils/refusals.ts";
import type { AttemptCost, WalletHold } from "@/utils/wallet-hold.ts";

export type { UserBalance };

// Share the deadline across an account's keys at this edge location. A caller's
// model list can check several candidates, so read the cache once per request.
function walletCooldown(
    url: string,
    userId: string,
    ctx: Pick<ExecutionContext, "waitUntil">,
) {
    const key = new URL(
        `/__wallet-cooldown/${encodeURIComponent(userId)}`,
        url,
    );
    type Cooldown = { paidUntil: number; questUntil: number };
    let active: Cooldown | null | undefined;
    return {
        async remaining(paidOnly: boolean) {
            if (active === undefined) {
                try {
                    const cache = await caches.open("wallet-cooldowns");
                    const hit = await cache.match(key);
                    active = hit ? await hit.json<Cooldown>() : null;
                } catch {
                    // A cache failure must still run the normal funds check.
                    active = null;
                }
            }
            if (!active) return 0;
            const until = paidOnly ? active.paidUntil : active.questUntil;
            return Math.max(0, Math.ceil((until - Date.now()) / 1000));
        },
        start(balance: UserBalance) {
            // Running out of Quest credit must not restart an earlier paid wait.
            const now = Date.now();
            const until = now + EMPTY_BALANCE_SECONDS * 1000;
            active ??= { paidUntil: 0, questUntil: 0 };
            if (active.paidUntil <= now) active.paidUntil = until;
            if (balance.tierBalance <= 0 && active.questUntil <= now)
                active.questUntil = until;
            const headers = {
                "Cache-Control": `max-age=${EMPTY_BALANCE_SECONDS}`,
            };
            const entry = Response.json(active, { headers });
            ctx.waitUntil(
                caches
                    .open("wallet-cooldowns")
                    .then((cache) => cache.put(key, entry))
                    .catch(() => {}),
            );
        },
    };
}

export type BalanceVariables = {
    walletHold?: WalletHold;
    /** What one provider attempt is set to cost, when the route can tell before it runs. */
    attemptCost?: (candidate: FallbackCandidate) => AttemptCost;
    balance: {
        getBalance: (userId: string) => Promise<UserBalance>;
        cooldown?: ReturnType<typeof walletCooldown>;
        /** Records what a charge during the request left in the wallet. */
        setBalance?: (userId: string, left: UserBalance) => void;
        balanceCheckResult?: BalanceCheckResult;
    };
};

export type BalanceEnv = {
    Bindings: CloudflareBindings;
    Variables: LoggerVariables & AuthVariables & BalanceVariables;
};

export const balance = createMiddleware<BalanceEnv>(async (c, next) => {
    const log = c.get("log").getChild("balance");
    const db = drizzle(c.env.DB);
    const balanceCache = new Map<string, UserBalance>();

    const fetchBalanceWithErrorHandling = async (
        userId: string,
    ): Promise<UserBalance> => {
        const cached = balanceCache.get(userId);
        if (cached) return cached;

        try {
            const userBalance = await getFundedUserBalance(
                db,
                c.env.DB,
                userId,
            );
            balanceCache.set(userId, userBalance);
            return userBalance;
        } catch (error) {
            log.error("Failed to get balance for user {userId}", {
                userId,
            });
            throw new HTTPException(503, {
                message: "Unable to verify balance. Please try again shortly.",
                cause: error instanceof Error ? (error.cause ?? error) : error,
            });
        }
    };

    const balanceState: BalanceVariables["balance"] = {
        getBalance: fetchBalanceWithErrorHandling,
        cooldown:
            c.var.auth?.user &&
            walletCooldown(c.req.url, c.var.auth.user.id, c.executionCtx),
        setBalance: (userId, left) => {
            const cached = balanceCache.get(userId);
            if (cached) balanceCache.set(userId, { ...cached, ...left });
        },
    };

    c.set("balance", balanceState);

    await next();
});
