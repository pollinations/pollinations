import { createBalanceCheckResult } from "@shared/billing/balance.ts";
import {
    balanceFromAuthenticatedUser,
    getFundedUserBalance,
    mayOverdraw,
} from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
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
import { paidFallbackRefusal, requireFunds } from "@/utils/refusals.ts";
import {
    explainsFailure,
    type FallbackCandidate,
    fallbackCandidates,
} from "../fallback.ts";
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

/** Catalog routes keep the existing quote; a caller choice must afford its own. */
export async function requireModelAttemptAccess(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    const model = c.var.model;
    const callerList = model?.requested.includes(",");
    const primary = fallbackCandidates(model)[0];
    if (candidate.definition && callerList) {
        await checkBalance(
            c.var,
            c.env,
            { resolved: candidate.id, definition: candidate.definition },
            true,
        );
    }
    // A paid-only fallback behind a Quest model runs only for callers who can
    // spend paid credit. Quest credit still pays first, as for the model asked for.
    // Reads the wallet live: the admission balance can predate the primary attempt.
    const userId = c.var.auth?.user?.id;
    if (
        !callerList &&
        userId &&
        candidate.entry &&
        candidate.definition?.paidOnly &&
        !primary.definition?.paidOnly &&
        (c.var.auth.apiKey?.questPollenOnly ||
            (await getFundedUserBalance(drizzle(c.env.DB), c.env.DB, userId))
                .packBalance <= 0)
    ) {
        throw explainsFailure(paidFallbackRefusal(c));
    }
    await enforceModelRateLimit(c, candidate, callerList);
    // A provider switch serves the same purchase. Its hold stays in place,
    // including the concurrency slot and the key budget already reserved.
    if (!callerList && c.var.walletHold) return;
    await reserveAttemptFunds(c, callerList ? candidate : primary);
}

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
