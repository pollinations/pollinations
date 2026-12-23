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
import type { AttemptCost, WalletHold } from "@/utils/wallet-hold.ts";

export type { UserBalance };

export type BalanceVariables = {
    walletHold?: WalletHold;
    /** What one provider attempt is set to cost, when the route can tell before it runs. */
    attemptCost?: (candidate: FallbackCandidate) => AttemptCost;
    balance: {
        getBalance: (userId: string) => Promise<UserBalance>;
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
        setBalance: (userId, left) => {
            const cached = balanceCache.get(userId);
            if (cached) balanceCache.set(userId, { ...cached, ...left });
        },
    };

    c.set("balance", balanceState);

    await next();
});
