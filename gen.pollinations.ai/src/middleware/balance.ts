import type {
    BalanceCheckResult,
    UserBalance,
} from "@shared/billing/balance.ts";
import { getFundedUserBalance } from "@shared/billing/internal-automation.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { drizzle } from "drizzle-orm/d1";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";

export type { UserBalance };

export type ApiKeyBudgetReservation = {
    apiKeyId: string;
    amount: number;
};

export type BalanceVariables = {
    /** Paid funding selected before execution. Also used by direct MCP and sandbox calls. */
    fundingBucket?: "pack";
    paidHold?: { id: string; amount: number };
    /** Sandbox creation checks available funds and the resulting lease price in one admission. */
    questDailyExhausted?: boolean;
    balance: {
        getBalance: (userId: string) => Promise<UserBalance>;
        balanceCheckResult?: BalanceCheckResult;
        /** The request's original funding decision, before trying a model list. */
        admittedBalance?: BalanceCheckResult;
        /** Listed price of this request on the given model, when its options set it; the balance check prefers it to the model's average. */
        requestPrice?: (model: {
            resolved: string;
            definition: ModelDefinition;
        }) => number | undefined;
        apiKeyBudgetEstimate?: number;
        apiKeyReservation?: ApiKeyBudgetReservation;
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
                error: error instanceof Error ? error.message : String(error),
            });
            throw new HTTPException(503, {
                message: "Unable to verify balance. Please try again shortly.",
                cause: error instanceof Error ? (error.cause ?? error) : error,
            });
        }
    };

    const balanceState: BalanceVariables["balance"] = {
        getBalance: fetchBalanceWithErrorHandling,
    };

    c.set("balance", balanceState);

    await next();
});
