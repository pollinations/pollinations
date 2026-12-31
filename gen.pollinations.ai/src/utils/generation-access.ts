import { createBalanceCheckResult } from "@shared/billing/balance.ts";
import { UNSIZED_HOLD } from "@shared/billing/hold-limits.ts";
import {
    balanceFromAuthenticatedUser,
    getFundedUserBalance,
    mayOverdraw,
} from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import {
    isPaidBackup,
    reserveQuestBackupSpend,
} from "@shared/billing/quest-backup-budget.ts";
import { moveWalletHoldToPaid } from "@shared/billing/wallet-holds.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { isFlatRateModel, isFreeModel } from "@shared/registry/registry.ts";
import { getModelStats } from "@shared/utils/model-stats.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { UnofficialStatusCode } from "hono/utils/http-status";
import type { Env } from "@/env.ts";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { getEstimatedPrice } from "@/utils/model-stats.ts";
import { paidFallbackRefusal, requireFunds } from "@/utils/refusals.ts";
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
 * The Quest balance pays only where the route holds funds before the provider
 * runs (per-attempt holds or a running realtime session hold). Admission and
 * settlement must use the same policy.
 */
export function requiresPaidBalance(
    modelPaidOnly = false,
    reservesFunds = false,
): boolean {
    return modelPaidOnly || !reservesFunds;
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
    /** The route holds funds before the provider runs (including realtime sessions). */
    reservesFunds = reservesAttempts,
): Promise<void> {
    const { auth, balance, log } = vars;
    if (!auth.user?.id) return;

    const isPaidOnly = requiresPaidBalance(
        model.definition.paidOnly,
        reservesFunds,
    );
    const user = auth.user;
    // A legacy API request on its own model skips wallet and key-budget
    // admission: no balance read or refill, and no key budget reserved. The
    // balance loaded at sign-in only labels the usage event's meter.
    if (mayOverdraw(user.id, auth.apiKey?.id, model.resolved)) {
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
                  (await getModelStats(env, log)) ?? { data: [] },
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
            reservesFunds,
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
}

/**
 * Wallet and key budget preflight for charges known before execution
 * (sandbox leases, fixed-price tools), or `undefined` when the cost is known
 * only from a receipt. Money is set aside either way, and the hold is
 * returned for the charge to settle.
 */
export async function requireAccountFunds(
    c: Context<Env>,
    price: number | undefined,
): Promise<WalletHold | undefined> {
    const userId = c.var.auth.requireUser().id;
    const balances = await requireFunds(
        c,
        withByopMarkup(
            price ?? 0,
            Boolean(c.var.auth.apiKey?.byopMarkupApplies),
        ),
        () => getFundedUserBalance(drizzle(c.env.DB), c.env.DB, userId),
        { paidOnly: requiresPaidBalance(false, true) },
    );
    return reserveFunds(c, false, price, balances);
}

/**
 * Keep the requested price. Quest credit funds a paid-only backup while its
 * hold fits in the day's cap; otherwise the backup moves the hold to paid
 * credit. Live voice keeps spending after it starts, so it always does.
 */
export async function requirePaidFallbackAccess(
    c: Context<Env>,
    candidate: FallbackCandidate,
    hold: WalletHold | undefined = c.var.walletHold,
    questFunded = true,
): Promise<void> {
    if (
        !isPaidBackup(candidate.definition, c.var.model?.definition) ||
        hold?.bucket === "pack" ||
        hold?.questBackup !== undefined
    )
        return;

    if (c.var.skippedPaidFallback) throw c.var.skippedPaidFallback;
    const { auth } = c.var;
    if (hold) {
        const db = drizzle(c.env.DB);
        // At least an unsized hold, which can shrink to a nearly empty
        // balance, so at most 100 backups run on the budget at once.
        const reserve = Math.max(hold.amount, UNSIZED_HOLD);
        const day = questFunded
            ? await reserveQuestBackupSpend(db, reserve)
            : undefined;
        if (day) {
            hold.questBackup = { day, amount: reserve };
            return;
        }
        const amount = auth.apiKey?.questPollenOnly
            ? undefined
            : await moveWalletHoldToPaid(
                  db,
                  auth.requireUser().id,
                  hold.id,
                  hold.minimum,
              );
        if (amount !== undefined) {
            hold.bucket = "pack";
            hold.amount = amount;
            return;
        }
    }
    const refusal = paidFallbackRefusal(c, questFunded);
    c.set("skippedPaidFallback", refusal);
    throw refusal;
}

/** Catalog routes keep the existing quote; a caller choice must afford its own. */
export async function requireModelAttemptAccess(
    c: Context<Env>,
    candidate: FallbackCandidate,
    beforeHold?: () => Promise<void>,
) {
    // Nobody is left to answer: a provider attempt would only spend
    // money, and a hold it reserved after the disconnect deadline would stay
    // until it expires.
    if (c.req.raw.signal.aborted)
        throw new HTTPException(499 as UnofficialStatusCode);
    const model = c.var.model;
    const callerList = model?.requested.includes(",");
    if (candidate.definition && callerList) {
        await checkBalance(
            c.var,
            c.env,
            { resolved: candidate.id, definition: candidate.definition },
            true,
        );
    } else {
        await requirePaidFallbackAccess(c, candidate);
    }
    const release = await enforceModelRateLimit(c, candidate, callerList);
    try {
        // A scan settles before the key budget or wallet sets money aside.
        if (beforeHold) await beforeHold();
        // A provider switch serves the same purchase and keeps its wallet hold.
        if (callerList || !c.var.walletHold) {
            const quote = callerList ? candidate : fallbackCandidates(model)[0];
            await reserveAttemptFunds(c, quote);
        }
        return release;
    } catch (error) {
        await release?.();
        throw error;
    }
}

export async function requireGenerationAccess(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
    reservesAttempts = false,
    reservesFunds = reservesAttempts,
): Promise<void> {
    vars.auth.requireUser();
    vars.auth.requireModelAccess();
    await checkBalance(vars, env, vars.model, reservesAttempts, reservesFunds);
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
        try {
            await requireListAccess(c.var, c.env);
        } catch (error) {
            const { auth, balance } = c.var;
            const user = auth.user;
            if (
                c.env.ENVIRONMENT !== "staging" ||
                c.req.path !== "/v1/chat/completions" ||
                !user ||
                !auth.apiKey?.rawKey?.startsWith("sk_") ||
                !(error instanceof PaymentRequiredError) ||
                !error.retryAfter ||
                (user.tierBalance ?? 0) > 0 ||
                (user.packBalance ?? 0) > 0
            )
                throw error;

            // A cached zero can outlive a top-up. Only a live, fully empty
            // wallet may ask the Snippet to block all models for this key.
            const live = await balance.getBalance(user.id);
            if (
                live.tierBalance <= 0 &&
                live.packBalance <= 0 &&
                !live.questPollenRestricted
            ) {
                c.header("X-Pollinations-Empty-Wallet", "1");
                throw error;
            }
            const refreshed = {
                ...user,
                ...live,
                questPollenRestricted: live.questPollenRestricted ?? false,
            };
            await requireListAccess(
                { ...c.var, auth: { ...auth, user: refreshed } },
                c.env,
            );
        }
        await next();
    },
);
