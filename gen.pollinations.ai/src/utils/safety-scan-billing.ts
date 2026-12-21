import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    releaseWalletHold,
    settleWalletHold,
} from "@shared/billing/wallet-holds.ts";
import { sendToTinybird } from "@shared/events.ts";
import type { priceSafetyScan } from "@shared/registry/safety-pricing.ts";
import {
    priceToEventParams,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import { getRoutePath } from "@shared/util.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { requestIdentity } from "@/middleware/track.ts";
import { reserveFunds, type WalletHold } from "./wallet-hold.ts";

/** Safety checks spend the paid balance only, whichever model they run for. */
export async function reserveSafetyScan(c: Context<Env>, maximum: number) {
    c.var.auth.requireUser();
    c.var.auth.requireModelAccess();
    return reserveFunds(c, true, maximum, undefined, true);
}

export async function finishSafetyScan(
    c: Context<Env>,
    hold: WalletHold,
    receipt?: ReturnType<typeof priceSafetyScan>,
) {
    const db = drizzle(c.env.DB);
    const auth = c.var.auth;
    const userId = auth.requireUser().id;
    if (!receipt?.price) {
        await releaseWalletHold(db, userId, hold.id);
        return;
    }
    // The hold set the key budget aside; settling debits both.
    const settled = await settleWalletHold(db, userId, hold.id, receipt.price);
    if (!settled) throw new Error("Missing wallet hold for safety scan");
    // Generation holds are sized from balances read earlier in the request:
    // at admission, and again for each model in a caller's list. Take the
    // scan off each, or a balance under UNSIZED_HOLD pays the scan and then
    // gets a 402.
    const left = {
        tierBalance: settled.tierBalance ?? 0,
        packBalance: settled.packBalance ?? 0,
    };
    const admitted = c.var.balance?.balanceCheckResult?.balances;
    const meter = `v1:meter:${settled.bucket}` as const;
    if (admitted?.[meter] !== undefined)
        admitted[meter] = left[`${settled.bucket}Balance`];
    c.var.balance?.setBalance?.(userId, left);
    // A NULL balance column still counts as a known balance of zero.
    if (
        auth.user?.tierBalance !== undefined &&
        auth.user.packBalance !== undefined
    )
        Object.assign(auth.user, left);
    const key = auth.apiKey;
    if (hold.keyReserved && key?.pollenBalance != null)
        key.pollenBalance = roundPollenLedgerAmount(
            key.pollenBalance - receipt.price,
        );
    const now = new Date();
    c.executionCtx.waitUntil(
        sendToTinybird(
            {
                id: hold.id,
                requestId: c.var.requestId,
                requestPath:
                    c.var.generationExecution?.originalPath ?? getRoutePath(c),
                startTime: now,
                endTime: now,
                eventType: "safety.scan",
                environment: c.env.ENVIRONMENT,
                ...requestIdentity(auth),
                ...payerBucketToMeter(settled.bucket),
                modelRequested: "pollinations/prompt-safety",
                resolvedModelRequested: "pollinations/prompt-safety",
                modelUsed: "pollinations/prompt-safety",
                modelProviderUsed: "aws-bedrock",
                isBilledUsage: true,
                isFinal: true,
                fallbackUsed: false,
                // The scan completed and was paid, even when it blocked.
                responseStatus: 200,
                ...priceToEventParams(),
                ...usageToEventParams(),
                adjustmentUnits: receipt.units,
                adjustmentCosts: receipt.costs,
                totalCost: receipt.cost,
                totalPrice: receipt.price,
                devPrice: receipt.price,
            },
            c.env.TINYBIRD_INGEST_URL,
            c.env.TINYBIRD_INGEST_TOKEN,
            c.var.log,
        ),
    );
}
