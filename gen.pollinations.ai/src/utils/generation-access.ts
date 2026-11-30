import {
    type BalanceCheckResult,
    createBalanceCheckResult,
    type UserBalance,
} from "@shared/billing/balance.ts";
import { canCoverEstimatedCharge } from "@shared/billing/bucket-selection.ts";
import {
    atomicAdjustApiKeyBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import { getFundedUserBalance } from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import {
    releasePaidWallet,
    reservePaidWallet,
} from "@shared/billing/paid-holds.ts";
import {
    localPaidHoldsEnabled,
    localTextLimits,
    PAID_REQUEST_HOLD,
} from "@shared/billing/text-limits.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { isFlatRateModel, isFreeModel } from "@shared/registry/registry.ts";
import { getModelStats } from "@shared/utils/model-stats.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "@/env.ts";
import type { FallbackCandidate } from "@/fallback.ts";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { getEstimatedPrice } from "@/utils/model-stats.ts";
import {
    insufficientPaidHold,
    keyReservationFailed,
    QuestDailyLimitError,
    requireFunds,
} from "@/utils/refusals.ts";
import { enforceModelRateLimit } from "./model-rate-limit.ts";
import {
    getPaidRequestHoldQuote,
    paidHoldForCost,
} from "./paid-request-hold.ts";

type GenerationAccessVariables = AuthVariables &
    BalanceVariables &
    ModelVariables &
    LoggerVariables;

type GenerationAccessEnv = {
    Bindings: CloudflareBindings;
    Variables: GenerationAccessVariables;
};

/** Use the same per-request price and wallet permissions as requireFunds. */
function checkedFunding(
    wallet: UserBalance,
    estimate: number,
    questOnly: boolean,
    paidOnly: boolean,
    free: boolean,
    dailyExhausted: boolean,
    minimumPaid = 0,
) {
    if (free) return { textFunding: { quest: true, paid: false } };
    const paid =
        !questOnly &&
        (minimumPaid
            ? wallet.packBalance >= minimumPaid
            : canCoverEstimatedCharge(
                  { ...wallet, tierBalance: 0 },
                  estimate,
                  paidOnly,
              ));
    const quest =
        !paidOnly &&
        canCoverEstimatedCharge({ ...wallet, packBalance: 0 }, estimate);
    if (quest && dailyExhausted) {
        if (!paid || !wallet.allowPaidOverflow)
            throw new QuestDailyLimitError();
        return { textFunding: { quest: false, paid: true }, forcePaid: true };
    }
    return {
        textFunding: { quest, paid },
        ...(!quest && paid && { forcePaid: true }),
    };
}

export function textFundingEligibility(c: Context<Env>) {
    return (
        c.var.balance.balanceCheckResult?.textFunding ?? {
            quest: true,
            paid: false,
        }
    );
}

export function settlementFunding(c: {
    var: BalanceVariables;
    env: CloudflareBindings;
}) {
    return {
        forcePaid:
            c.var.fundingBucket === "pack" ||
            c.var.balance?.balanceCheckResult?.forcePaid === true,
        paidHoldId: c.var.paidHold?.id,
        questAdmitted: localPaidHoldsEnabled(c.env) && !c.var.paidHold,
        trackDailyQuestSpend: localTextLimits(c.env).dailyQuestPollen > 0,
    };
}

async function acquirePaidHold(c: Context<Env>, required: number) {
    const current = c.var.paidHold;
    if (current && current.amount >= required) return;
    const userId = c.var.auth.requireUser().id;
    const id = c.var.requestId;
    const amount = await reservePaidWallet(
        drizzle(c.env.DB),
        userId,
        id,
        required,
    );
    if (amount === undefined) throw insufficientPaidHold(c, required);
    c.set("paidHold", { id, amount });
    c.set("fundingBucket", "pack");
}

export async function releasePaidHold(c: {
    var: AuthVariables & BalanceVariables;
    env: CloudflareBindings;
}) {
    const hold = c.var.paidHold;
    const userId = c.var.auth.user?.id;
    if (hold && userId)
        await releasePaidWallet(drizzle(c.env.DB), userId, hold.id);
}

export async function reserveGenerationPaidHold(c: Context<Env>) {
    if (!localPaidHoldsEnabled(c.env) || !settlementFunding(c).forcePaid)
        return;
    await acquirePaidHold(c, await getPaidRequestHoldQuote(c));
}

export async function checkBalance(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
    model: Pick<
        ModelVariables["model"],
        "resolved" | "definition"
    > = vars.model,
    admitted?: BalanceCheckResult,
): Promise<void> {
    const { auth, balance, log } = vars;
    if (!auth.user?.id) return;

    const isPaidOnly = model.definition.paidOnly;
    const requestPrice = balance.requestPrice?.(model);
    const estimatedCost = withByopMarkup(
        requestPrice ??
            getEstimatedPrice(
                await getModelStats(env.KV, log),
                model.resolved,
                model.definition,
            ),
        Boolean(auth.apiKey?.byopMarkupApplies),
    );
    const userId = auth.user.id;
    const pinnedPaid =
        vars.fundingBucket === "pack" || admitted?.forcePaid === true;
    const free = isFreeModel(model.definition);
    const userBalance = await requireFunds(
        { var: vars, env },
        estimatedCost,
        async () => {
            const wallet = await balance.getBalance(userId);
            return pinnedPaid ? { ...wallet, tierBalance: 0 } : wallet;
        },
        {
            minimumPaid: localPaidHoldsEnabled(env) ? PAID_REQUEST_HOLD : 0,
            paidOnly: isPaidOnly,
            free,
            realtimeMedian:
                model.definition.category === "realtime" &&
                requestPrice === undefined &&
                !isFlatRateModel(model.definition),
        },
    );

    const limits = localTextLimits(env);
    const text =
        model.definition.category === "text" ||
        model.definition.category === "decision";
    const localFunding =
        localPaidHoldsEnabled(env) ||
        limits.dailyQuestPollen > 0 ||
        (text && (limits.questConcurrency > 0 || limits.totalConcurrency > 0));
    // Recheck a caller-listed candidate's own price, using the day limit
    // decision from when this job was admitted (including detached retries).
    const dailyExhausted = admitted
        ? admitted.questDailyExhausted === true
        : limits.dailyQuestPollen > 0 &&
          (userBalance.questSpentToday ?? 0) >= limits.dailyQuestPollen;
    const funding = localFunding
        ? checkedFunding(
              userBalance,
              estimatedCost,
              Boolean(auth.apiKey?.questPollenOnly),
              Boolean(isPaidOnly),
              free,
              dailyExhausted,
              localPaidHoldsEnabled(env) ? PAID_REQUEST_HOLD : 0,
          )
        : undefined;
    balance.balanceCheckResult = {
        ...createBalanceCheckResult(
            userBalance,
            isPaidOnly || pinnedPaid || funding?.forcePaid,
        ),
        ...funding,
        ...(dailyExhausted && { questDailyExhausted: true }),
        ...(pinnedPaid && { forcePaid: true }),
    };
    if (typeof auth.apiKey?.pollenBalance === "number") {
        balance.apiKeyBudgetEstimate = Math.max(0, estimatedCost);
    }
}

/**
 * Wallet and key budget preflight for charges known before execution
 * (sandbox leases) or only after it (MCP tool receipts, price 0).
 */
export async function requireAccountFunds(
    c: Context<Env>,
    basePrice: number,
    includeMarkup = localPaidHoldsEnabled(c.env),
): Promise<void> {
    const price = withByopMarkup(
        basePrice,
        includeMarkup && !!c.var.auth.apiKey?.byopMarkupApplies,
    );
    const userId = c.var.auth.requireUser().id;
    const minimumPaid = localPaidHoldsEnabled(c.env)
        ? paidHoldForCost(price)
        : 0;
    const wallet = await requireFunds(
        c,
        price,
        async () => {
            const balance = await getFundedUserBalance(
                drizzle(c.env.DB),
                c.env.DB,
                userId,
            );
            return c.var.fundingBucket === "pack"
                ? { ...balance, tierBalance: 0 }
                : balance;
        },
        { minimumPaid },
    );
    const daily = localTextLimits(c.env).dailyQuestPollen;
    const holds = localPaidHoldsEnabled(c.env);
    if (!daily && !holds) return;
    const exhausted =
        c.var.questDailyExhausted ??
        (daily > 0 && (wallet.questSpentToday ?? 0) >= daily);
    c.set("questDailyExhausted", exhausted);
    if (
        checkedFunding(
            wallet,
            price,
            Boolean(c.var.auth.apiKey?.questPollenOnly),
            false,
            false,
            exhausted,
            minimumPaid,
        ).forcePaid
    ) {
        c.set("fundingBucket", "pack");
        if (holds) await acquirePaidHold(c, minimumPaid);
    }
}

export async function reserveApiKeyBudget(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
): Promise<void> {
    const apiKeyId = vars.auth.apiKey?.id;
    const amount = vars.balance.apiKeyBudgetEstimate;
    if (!apiKeyId || amount === undefined) return;

    const db = drizzle(env.DB);
    const reserved = vars.balance.apiKeyReservation?.amount ?? 0;
    if (vars.balance.apiKeyReservation && amount <= reserved) return;
    const reservation = await atomicReserveApiKeyBalance(
        db,
        apiKeyId,
        amount - reserved,
    );
    if (!reservation.ok) {
        throw keyReservationFailed({ var: vars, env });
    }
    vars.balance.apiKeyReservation = {
        apiKeyId,
        amount: reserved + reservation.reserved,
    };
}

/** Catalog routes keep the existing quote; a caller choice must afford its own. */
export async function requireModelAttemptAccess(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    if (candidate.definition && c.var.model.requested.includes(",")) {
        const balance = c.var.balance;
        balance.admittedBalance ??= balance.balanceCheckResult;
        await checkBalance(
            c.var,
            c.env,
            {
                resolved: candidate.id,
                definition: candidate.definition,
            },
            balance.admittedBalance,
        );
        await reserveApiKeyBudget(c.var, c.env);
        await reserveGenerationPaidHold(c);
    }
    await enforceModelRateLimit(c, candidate);
}

export async function releaseApiKeyBudgetReservation(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
): Promise<void> {
    const reservation = vars.balance.apiKeyReservation;
    if (!reservation) return;

    const db = drizzle(env.DB);
    const { ok } = await atomicAdjustApiKeyBalance(
        db,
        reservation.apiKeyId,
        -reservation.amount,
    );
    if (!ok) {
        throw new Error(
            `API key budget release affected 0 rows for ${reservation.apiKeyId}`,
        );
    }
    vars.balance.apiKeyReservation = undefined;
}

export const apiKeyBudgetReservation = createMiddleware<Env>(
    async (c, next) => {
        // A caller's list reserves as each model is tried, so a reservation
        // that fails skips only that model.
        try {
            if (!c.var.model.requested.includes(",")) {
                await reserveApiKeyBudget(c.var, c.env);
            }
            await reserveGenerationPaidHold(c);
            await next();
        } catch (error) {
            await releaseApiKeyBudgetReservation(c.var, c.env);
            throw error;
        }
    },
);

export async function requireGenerationAccess(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
): Promise<void> {
    vars.auth.requireUser();
    vars.auth.requireModelAccess();
    await checkBalance(vars, env);
}

/**
 * Routes that try a caller's whole list need one model in it the caller can
 * afford; the attempt gate skips the others. Realtime serves only the first
 * model, so it keeps `requireGenerationAccess`.
 */
async function requireListAccess(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
): Promise<void> {
    if (!vars.model.requested.includes(",")) {
        return requireGenerationAccess(vars, env);
    }
    vars.auth.requireUser();
    vars.auth.requireModelAccess();
    const listed = [
        vars.model,
        ...(vars.model.fallbackEntries ?? []).map((entry) => ({
            resolved: entry.id,
            definition: entry.definition,
        })),
    ];
    let refusal: unknown;
    for (const model of listed) {
        try {
            return await checkBalance(vars, env, model);
        } catch (error) {
            if (
                !(error instanceof PaymentRequiredError) &&
                !(error instanceof QuestDailyLimitError)
            )
                throw error;
            refusal ??= error;
        }
    }
    throw refusal;
}

export const generationAccess = createMiddleware<GenerationAccessEnv>(
    async (c, next) => {
        await requireListAccess(c.var, c.env);
        await next();
    },
);
