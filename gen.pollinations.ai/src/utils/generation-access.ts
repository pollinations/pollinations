import { createBalanceCheckResult } from "@shared/billing/balance.ts";
import {
    atomicAdjustApiKeyBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import {
    balanceFromAuthenticatedUser,
    getFundedUserBalance,
    mayOverdraw,
} from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import { releaseWalletHold } from "@shared/billing/wallet-holds.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { isFlatRateModel, isFreeModel } from "@shared/registry/registry.ts";
import { getModelStats } from "@shared/utils/model-stats.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "@/env.ts";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { getEstimatedPrice } from "@/utils/model-stats.ts";
import { keyReservationFailed, requireFunds } from "@/utils/refusals.ts";
import { type FallbackCandidate, fallbackCandidates } from "../fallback.ts";
import { enforceModelRateLimit } from "./model-rate-limit.ts";
import {
    reserveAttemptFunds,
    reserveFunds,
    type WalletHold,
} from "./wallet-hold.ts";

type GenerationAccessVariables = AuthVariables &
    BalanceVariables &
    ModelVariables &
    LoggerVariables;

type GenerationAccessEnv = {
    Bindings: CloudflareBindings;
    Variables: GenerationAccessVariables;
};

/**
 * The Quest balance pays only where each attempt's cost is set aside before
 * the provider runs. Live voice holds a running amount instead and stays
 * paid-only. Admission and settlement must use the same policy.
 */
export function requiresPaidBalance(
    modelPaidOnly = false,
    reservesAttempts = false,
): boolean {
    return modelPaidOnly || !reservesAttempts;
}

export async function checkBalance(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
    model: Pick<
        ModelVariables["model"],
        "resolved" | "definition"
    > = vars.model,
    /** Every provider call on this route reserves its cost first. */
    reservesAttempts = false,
): Promise<void> {
    const { auth, balance, log } = vars;
    if (!auth.user?.id) return;

    const isPaidOnly = requiresPaidBalance(
        model.definition.paidOnly,
        reservesAttempts,
    );
    const user = auth.user;
    // A legacy API request on its own model skips wallet and key-budget
    // admission: no balance read or refill, and no key budget reserved. The
    // balance loaded at sign-in only labels the usage event's meter. An
    // earlier model in a caller's list may have reserved key budget; this
    // one is never charged against it, so that reservation goes back.
    if (mayOverdraw(user.id, auth.apiKey?.id, model.resolved)) {
        balance.apiKeyBudgetEstimate = undefined;
        await releaseApiKeyBudgetReservation(vars, env);
        balance.balanceCheckResult = createBalanceCheckResult(
            {
                tierBalance: user.tierBalance ?? 0,
                packBalance: user.packBalance ?? 0,
            },
            isPaidOnly,
        );
        return;
    }
    // A route that sets each attempt's cost aside checks the same estimate
    // here, so a refusal comes before the request joins a shared run; the
    // hold still decides. Live voice checks the model's usual price instead.
    const estimate = reservesAttempts
        ? vars.attemptCost?.({
              id: model.resolved,
              definition: model.definition,
              communityEndpoint:
                  model.resolved === vars.model.resolved
                      ? vars.model.communityEndpoint
                      : undefined,
          })
        : undefined;
    const estimatedCost = withByopMarkup(
        reservesAttempts
            ? typeof estimate === "number"
                ? estimate
                : (estimate?.atLeast ?? 0)
            : getEstimatedPrice(
                  (await getModelStats(env.KV, log)) ?? { data: [] },
                  model.resolved,
                  model.definition,
              ),
        Boolean(auth.apiKey?.byopMarkupApplies),
    );
    const loadedBalance = reservesAttempts
        ? balanceFromAuthenticatedUser(user)
        : undefined;
    const userBalance = await requireFunds(
        { var: vars, env },
        estimatedCost,
        async () => loadedBalance ?? balance.getBalance(user.id),
        {
            paidOnly: isPaidOnly,
            reservesFunds: reservesAttempts,
            free: isFreeModel(model.definition),
            realtimeMedian:
                model.definition.category === "realtime" &&
                !isFlatRateModel(model.definition),
        },
    );

    balance.balanceCheckResult = createBalanceCheckResult(
        userBalance,
        isPaidOnly,
    );
    if (typeof auth.apiKey?.pollenBalance === "number") {
        balance.apiKeyBudgetEstimate = Math.max(0, estimatedCost);
    }
}

export type AccountFundsHold = WalletHold & {
    keyReservation?: { apiKeyId: string; amount: number };
};

/**
 * Wallet and key budget preflight for charges known before execution
 * (sandbox leases, fixed-price tools), or `undefined` when the cost is known
 * only from a receipt. A known price also reserves the key's budget
 * atomically, so concurrent charges cannot overspend it.
 */
export async function requireAccountFunds(
    c: Context<Env>,
    price: number | undefined,
): Promise<AccountFundsHold | undefined> {
    const userId = c.var.auth.requireUser().id;
    const db = drizzle(c.env.DB);
    const key = c.var.auth.apiKey;
    const balances = await requireFunds(
        c,
        withByopMarkup(price ?? 0, Boolean(key?.byopMarkupApplies)),
        () => getFundedUserBalance(db, c.env.DB, userId),
        { paidOnly: requiresPaidBalance(false, true) },
    );
    const hold: AccountFundsHold | undefined = await reserveFunds(
        c,
        false,
        price,
        balances,
    );
    if (
        !hold ||
        price === undefined ||
        !key ||
        typeof key.pollenBalance !== "number"
    ) {
        return hold;
    }
    try {
        const reservation = await atomicReserveApiKeyBalance(
            db,
            key.id,
            hold.amount,
        );
        if (!reservation.ok) throw keyReservationFailed(c, hold.amount);
        hold.keyReservation = {
            apiKeyId: key.id,
            amount: reservation.reserved,
        };
        return hold;
    } catch (error) {
        await releaseWalletHold(db, userId, hold.id);
        throw error;
    }
}

/** Hands the key reservation to handleBalanceDeduction, which reconciles it. */
export function takeAccountKeyReservation(hold?: AccountFundsHold): number {
    const amount = hold?.keyReservation?.amount ?? 0;
    if (hold) delete hold.keyReservation;
    return amount;
}

/** Releases whatever settlement did not take: the key reservation and the hold. */
export async function releaseAccountFunds(
    c: Context<Env>,
    hold?: AccountFundsHold,
): Promise<void> {
    if (!hold) return;
    const db = drizzle(c.env.DB);
    const reservation = hold.keyReservation;
    delete hold.keyReservation;
    try {
        if (reservation) {
            const { ok } = await atomicAdjustApiKeyBalance(
                db,
                reservation.apiKeyId,
                -reservation.amount,
            );
            // A deleted or now-unlimited key has no budget to refund.
            if (!ok) {
                c.var.log.warn("No finite budget to refund for key {keyId}", {
                    keyId: reservation.apiKeyId,
                });
            }
        }
    } finally {
        await releaseWalletHold(db, c.var.auth.requireUser().id, hold.id);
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
    // D1 stores eight decimals. Keep the reservation and its delta at that
    // precision so an exact-budget key never has to reserve a fraction twice.
    const target = roundPollenLedgerAmount(amount);
    if (vars.balance.apiKeyReservation && target <= reserved) return;
    const reservation = await atomicReserveApiKeyBalance(
        db,
        apiKeyId,
        roundPollenLedgerAmount(target - reserved),
    );
    if (!reservation.ok) {
        throw keyReservationFailed({ var: vars, env }, amount);
    }
    vars.balance.apiKeyReservation = {
        apiKeyId,
        amount: target,
    };
}

/** Catalog routes keep the existing quote; a caller choice must afford its own. */
export async function requireModelAttemptAccess(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    const model = c.var.model;
    const callerList = model?.requested.includes(",");
    if (candidate.definition && callerList) {
        await checkBalance(
            c.var,
            c.env,
            { resolved: candidate.id, definition: candidate.definition },
            true,
        );
        await reserveApiKeyBudget(c.var, c.env);
    }
    await enforceModelRateLimit(c, candidate, callerList);
    // A provider switch serves the same purchase. Its hold stays in place,
    // including the concurrency slot and the key budget already reserved.
    if (!callerList && c.var.walletHold) return;
    const quote = callerList ? candidate : fallbackCandidates(model)[0];
    await reserveAttemptFunds(c, quote);
    await reserveKeyBudgetForHold(c, quote);
}

/**
 * A key with a budget reserves what its wallet just set aside. For an attempt
 * priced only after it runs, a key with less left gives what it has, down to
 * the attempt's least cost: the key budget limits the user's spending, the
 * wallet hold limits ours. If the key cannot cover it, the wallet hold goes
 * back before the refusal.
 */
async function reserveKeyBudgetForHold(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    const hold = c.var.walletHold;
    const userId = hold && c.var.auth?.user?.id;
    if (
        !hold ||
        !userId ||
        typeof c.var.auth.apiKey?.pollenBalance !== "number"
    )
        return;
    const cost = c.var.attemptCost?.(candidate);
    const keyLeft = c.var.auth.apiKey.pollenBalance;
    c.var.balance.apiKeyBudgetEstimate =
        typeof cost === "number"
            ? hold.amount
            : Math.min(
                  hold.amount,
                  Math.max(
                      keyLeft,
                      withByopMarkup(
                          cost?.atLeast ?? 0,
                          Boolean(c.var.auth.apiKey.byopMarkupApplies),
                      ),
                  ),
              );
    try {
        await reserveApiKeyBudget(c.var, c.env);
    } catch (error) {
        await releaseWalletHold(drizzle(c.env.DB), userId, hold.id);
        c.set("walletHold", undefined);
        throw error;
    }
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

export const apiKeyBudgetReservation = createMiddleware<GenerationAccessEnv>(
    async (c, next) => {
        // A caller's list reserves as each model is tried, so a reservation
        // that fails skips only that model.
        if (!c.var.model.requested.includes(",")) {
            await reserveApiKeyBudget(c.var, c.env);
        }
        try {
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
    reservesAttempts = false,
): Promise<void> {
    vars.auth.requireUser();
    vars.auth.requireModelAccess();
    await checkBalance(vars, env, vars.model, reservesAttempts);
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
        return requireGenerationAccess(vars, env, true);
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
            return await checkBalance(vars, env, model, true);
        } catch (error) {
            if (!(error instanceof PaymentRequiredError)) throw error;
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
