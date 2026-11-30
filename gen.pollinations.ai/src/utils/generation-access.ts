import { createBalanceCheckResult } from "@shared/billing/balance.ts";
import {
    atomicAdjustApiKeyBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import { getFundedUserBalance } from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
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
import { keyReservationFailed, requireFunds } from "@/utils/refusals.ts";
import { enforceModelRateLimit } from "./model-rate-limit.ts";
import { requireQuestFunds } from "./quest-funds.ts";

type GenerationAccessVariables = AuthVariables &
    BalanceVariables &
    ModelVariables &
    LoggerVariables;

type GenerationAccessEnv = {
    Bindings: CloudflareBindings;
    Variables: GenerationAccessVariables;
};

/** Admission and settlement must use the same wallet policy during the incident. */
export function requiresPaidBalance(
    env: Pick<CloudflareBindings, "QUEST_SPENDING_PAUSED">,
    modelPaidOnly = false,
): boolean {
    return env.QUEST_SPENDING_PAUSED === "on" || modelPaidOnly;
}

export async function checkBalance(
    vars: GenerationAccessVariables,
    env: CloudflareBindings,
    model: Pick<
        ModelVariables["model"],
        "resolved" | "definition"
    > = vars.model,
): Promise<void> {
    const { auth, balance, log } = vars;
    if (!auth.user?.id) return;

    const isPaidOnly = requiresPaidBalance(env, model.definition.paidOnly);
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
    const userBalance = await requireFunds(
        { var: vars, env },
        estimatedCost,
        () => balance.getBalance(userId),
        {
            paidOnly: isPaidOnly,
            free: isFreeModel(model.definition),
            realtimeMedian:
                model.definition.category === "realtime" &&
                requestPrice === undefined &&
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

/**
 * Wallet and key budget preflight for charges known before execution
 * (sandbox leases, fixed-price tools), or `undefined` when the cost is known
 * only from a receipt. `cost` is our provider cost, when above the price.
 */
export async function requireAccountFunds(
    c: Context<Env>,
    price: number | undefined,
    cost = 0,
): Promise<void> {
    const userId = c.var.auth.requireUser().id;
    const paidOnly = requiresPaidBalance(c.env);
    const balance = await requireFunds(
        c,
        price ?? 0,
        () => getFundedUserBalance(drizzle(c.env.DB), c.env.DB, userId),
        { paidOnly },
    );
    await requireQuestFunds(
        c,
        balance,
        price === undefined ? undefined : Math.max(price, cost),
        paidOnly,
    );
}

/** Runs before every provider attempt, on every route that tries models. */
async function requireQuestAttemptFunds(
    c: Context<Env>,
    candidate: FallbackCandidate,
): Promise<void> {
    // Handlers also run without auth, as in tests.
    const userId = c.var.auth?.user?.id;
    // A free model commits no spend.
    if (!userId || (candidate.definition && isFreeModel(candidate.definition)))
        return;
    // Settlement may price a fallback at the listed model, so cover both.
    const estimates = [
        candidate,
        { ...candidate, definition: c.var.model?.definition },
    ].map((option) => c.var.attemptCost?.(option));
    const estimate = estimates.includes(undefined)
        ? undefined
        : Math.max(...(estimates as number[]));
    await requireQuestFunds(
        c,
        await c.var.balance.getBalance(userId),
        estimate === undefined
            ? undefined
            : withByopMarkup(
                  estimate,
                  Boolean(c.var.auth.apiKey?.byopMarkupApplies),
              ),
        requiresPaidBalance(c.env, candidate.definition?.paidOnly),
    );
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
        await checkBalance(c.var, c.env, {
            resolved: candidate.id,
            definition: candidate.definition,
        });
        await reserveApiKeyBudget(c.var, c.env);
    }
    await enforceModelRateLimit(c, candidate);
    await requireQuestAttemptFunds(c, candidate);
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
