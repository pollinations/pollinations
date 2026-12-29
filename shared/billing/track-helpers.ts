import { getLogger } from "@logtape/logtape";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
    COMMUNITY_MODEL_REWARD_RATE,
    type CommunityEndpointRuntime,
} from "../community-endpoints.ts";
import { apikey as apikeyTable } from "../db/better-auth.ts";
import {
    atomicAdjustApiKeyBalance,
    atomicCreditUserBalance,
    atomicDeductUserBalance,
    type Bucket,
} from "./deduction.ts";
import {
    byopClientAllowsMarkup,
    computeDevCredit,
    MARKUP_PCT,
} from "./markup.ts";
import { roundPollenLedgerAmount } from "./precision.ts";
import { settleWalletHold } from "./wallet-holds.ts";

const log = getLogger(["track", "helpers"]);

export type MarkupResolution = {
    devUserId: string;
    devCredit: number;
    markupRate: number;
};

export type CommunityModelRewardResolution = {
    userId: string;
    rewardRate: number;
    credit: number;
};

export type CommunityModelRewardInput = {
    userId: string;
    rewardRate: number;
    /**
     * What to pay the reward on, when that is not what the caller was charged.
     * A fallback owner is paid on their own listing: the caller bought the
     * model they asked for, so rewarding a share of that price would pay the
     * rescuer more than they charge for the same work.
     */
    basePrice?: number;
};

// Only public listings earn: the served one, or a public listing rescued by
// its owner's own nonpublic fallback.
export function selectCommunityModelReward(
    requestedCommunityEndpoint: CommunityEndpointRuntime | null | undefined,
    servedCommunityEndpoint: CommunityEndpointRuntime | null | undefined,
    servedPrice: number | undefined,
): CommunityModelRewardInput | null {
    if (servedCommunityEndpoint?.visibility === "public") {
        return {
            userId: servedCommunityEndpoint.ownerUserId,
            rewardRate: COMMUNITY_MODEL_REWARD_RATE,
            basePrice: servedPrice,
        };
    }

    if (
        requestedCommunityEndpoint?.visibility === "public" &&
        servedCommunityEndpoint?.ownerUserId ===
            requestedCommunityEndpoint.ownerUserId
    ) {
        return {
            userId: requestedCommunityEndpoint.ownerUserId,
            rewardRate: COMMUNITY_MODEL_REWARD_RATE,
            basePrice: servedPrice,
        };
    }

    return null;
}

interface DeductionParams {
    db: DrizzleD1Database;
    isBilledUsage: boolean;
    totalPrice?: number;
    userId?: string;
    apiKeyId?: string;
    apiKeyPollenBalance?: number | null;
    byopClientKeyId?: string | null;
    modelPaidOnly?: boolean;
    /** The key can spend only from the Quest balance. */
    questPollenOnly?: boolean;
    communityModelReward?: CommunityModelRewardInput | null;
    /**
     * The served attempt's reserved funds; settling it is the payer debit and
     * the key budget debit.
     */
    walletHoldId?: string;
}

export async function resolveDevMarkup(
    db: DrizzleD1Database,
    byopClientKeyId: string | null | undefined,
    baselinePrice: number,
    payerUserId: string | undefined,
): Promise<MarkupResolution | null> {
    if (!byopClientKeyId || !payerUserId) return null;

    const credit = computeDevCredit(baselinePrice);
    if (credit <= 0) return null;

    const [clientRow] = await db
        .select({
            userId: apikeyTable.referenceId,
            metadata: apikeyTable.metadata,
            prefix: apikeyTable.prefix,
            enabled: apikeyTable.enabled,
            expiresAt: apikeyTable.expiresAt,
        })
        .from(apikeyTable)
        .where(
            and(
                eq(apikeyTable.id, byopClientKeyId),
                eq(apikeyTable.prefix, "pk"),
                eq(apikeyTable.enabled, true),
                or(
                    isNull(apikeyTable.expiresAt),
                    gt(apikeyTable.expiresAt, new Date()),
                ),
            ),
        )
        .limit(1);

    if (!byopClientAllowsMarkup(clientRow, payerUserId)) return null;

    return {
        devUserId: clientRow.userId,
        devCredit: credit,
        markupRate: MARKUP_PCT,
    };
}

export function resolveCommunityModelReward(
    reward: CommunityModelRewardInput | null | undefined,
    baselinePrice: number,
    payerUserId: string | undefined,
): CommunityModelRewardResolution | null {
    if (!reward || !payerUserId) return null;
    // Never above what was charged: a target repriced between resolving the
    // fallback and settling the request must not pay out more than we took.
    const rewardBase = Math.min(
        reward.basePrice ?? baselinePrice,
        baselinePrice,
    );
    if (rewardBase <= 0 || reward.rewardRate <= 0) return null;

    const credit = roundPollenLedgerAmount(rewardBase * reward.rewardRate);
    if (credit <= 0) return null;

    return {
        userId: reward.userId,
        rewardRate: reward.rewardRate,
        credit,
    };
}

/**
 * Handles balance deduction and developer credits for billable requests.
 *
 * The pipeline, in order:
 *
 *   1. resolve markup eligibility (DB lookup) and the community reward (pure),
 *   2. compute `billedPrice` (baseline + markup, snapped to ledger precision),
 *   3. deduct the payer (user balance, then API-key budget),
 *   4. credit the dev (BYOP markup) and community owner (reward).
 *
 * Returns `billedPrice` — the rounded amount actually debited from the payer
 * (`totalPrice + devCredit`, snapped to `POLLEN_BILLING_PRECISION`). Callers
 * should use this for analytics/event totals so they match the ledger.
 */
export async function handleBalanceDeduction(params: DeductionParams): Promise<{
    markup: MarkupResolution | null;
    communityModelReward: CommunityModelRewardResolution | null;
    payerBucket: Bucket | null;
    postDeductionPackBalance: number | null;
    lastPackPollen: number | null;
    billedPrice: number;
    /** Set when an earlier call already settled this hold for this much. */
    alreadyBilled?: number;
}> {
    const {
        db,
        isBilledUsage,
        totalPrice,
        userId,
        apiKeyId,
        apiKeyPollenBalance,
        byopClientKeyId,
        modelPaidOnly,
        questPollenOnly,
        communityModelReward: communityModelRewardInput,
        walletHoldId,
    } = params;

    if (!isBilledUsage || totalPrice == null || totalPrice === 0) {
        return {
            markup: null,
            communityModelReward: null,
            payerBucket: null,
            postDeductionPackBalance: null,
            lastPackPollen: null,
            billedPrice: 0,
        };
    }

    // The caller already bears the upstream cost of their own community
    // endpoint. Do not charge them through Pollinations or pay them back a
    // partial reward. The reward input follows the endpoint that actually
    // served the request, so a fallback owned by somebody else is still billed.
    if (communityModelRewardInput?.userId === userId) {
        return {
            markup: null,
            communityModelReward: null,
            payerBucket: null,
            postDeductionPackBalance: null,
            lastPackPollen: null,
            billedPrice: 0,
        };
    }

    // 1. Resolve the two independent "who else gets money" inputs.
    let markup = await resolveDevMarkup(
        db,
        byopClientKeyId,
        totalPrice,
        userId,
    );
    let communityModelReward = resolveCommunityModelReward(
        communityModelRewardInput,
        totalPrice,
        userId,
    );

    // 2. The payer is charged baseline + markup (the community reward is paid
    //    out of the baseline, not added on top of what the payer owes).
    const billedPrice = computeBilledPrice(totalPrice, markup);

    // 3. Deduct the payer. Markup and reward credits go to the same bucket the
    //    payer drew from, so they are only possible once that bucket is known.
    let payerBucket: Bucket | null = null;
    let postDeductionPackBalance: number | null = null;
    let lastPackPollen: number | null = null;

    if (userId) {
        const deduction = walletHoldId
            ? await settleHeldDebit(db, userId, walletHoldId, billedPrice)
            : await deductUserBalance(
                  db,
                  userId,
                  billedPrice,
                  modelPaidOnly,
                  questPollenOnly,
              );
        if (!deduction) {
            // Already settled: never debit the payer or key, or pay credits twice.
            return {
                markup: null,
                communityModelReward: null,
                payerBucket: null,
                postDeductionPackBalance: null,
                lastPackPollen: null,
                billedPrice: 0,
                alreadyBilled: billedPrice,
            };
        }
        payerBucket = deduction.bucket;
        postDeductionPackBalance = deduction.postDeductionPackBalance;
        lastPackPollen = deduction.lastPackPollen;
        if (
            deduction.postDeductionBalance != null &&
            deduction.postDeductionBalance < 0
        ) {
            markup = null;
            communityModelReward = null;
            log.warn(
                "Suppressed generation credits because the payer's {bucket} balance is negative after deduction ({balance})",
                {
                    bucket: payerBucket,
                    balance: deduction.postDeductionBalance,
                },
            );
        }
    }

    // API key budgets are decremented by the amount the user authorized the
    // app to spend, including BYOP markup when it applies. Settling a hold
    // already did it. Later failures must not discard the committed debit.
    if (apiKeyId && hasApiKeyBudget(apiKeyPollenBalance) && !walletHoldId) {
        try {
            await debitApiKeyBudget(db, apiKeyId, billedPrice);
        } catch {
            log.error(
                "API key budget debit failed for {keyId} after committed debit",
                { keyId: apiKeyId },
            );
        }
    }

    // 4. Credits. Both require a payer bucket (nothing to net against
    //    otherwise) and write to it so the flows stay in balance.
    if (markup) {
        try {
            await creditDev(db, markup, payerBucket);
        } catch {
            log.error("Dev credit failed for {devUserId}", {
                devUserId: markup.devUserId,
            });
            markup = null;
        }
    }
    if (communityModelReward) {
        try {
            await creditCommunityOwner(db, communityModelReward, payerBucket);
        } catch {
            log.error("Community model reward failed for {userId}", {
                userId: communityModelReward.userId,
            });
            communityModelReward = null;
        }
    }

    return {
        markup,
        communityModelReward,
        payerBucket,
        postDeductionPackBalance,
        lastPackPollen,
        billedPrice,
    };
}

/**
 * Paid credit just before this charge, from the debit itself: concurrent
 * requests each see their own, so quest sums count only the spend it covered.
 */
export function paidBalanceBeforeCharge(deduction: {
    payerBucket: Bucket | null;
    postDeductionPackBalance: number | null;
    billedPrice: number;
}): number | null {
    return deduction.payerBucket === "pack" &&
        deduction.postDeductionPackBalance != null
        ? roundPollenLedgerAmount(
              deduction.postDeductionPackBalance + deduction.billedPrice,
          )
        : null;
}

/** Baseline charge + dev markup, snapped to the shared ledger precision. */
function computeBilledPrice(
    totalPrice: number,
    markup: MarkupResolution | null,
): number {
    return roundPollenLedgerAmount(totalPrice + (markup?.devCredit ?? 0));
}

/** Credit the dev the BYOP markup, into the bucket the payer drew from. */
async function creditDev(
    db: DrizzleD1Database,
    markup: MarkupResolution,
    payerBucket: Bucket | null,
): Promise<void> {
    if (!payerBucket) {
        throw new Error("BYOP markup requires a payer balance bucket");
    }
    const creditAmount = roundPollenLedgerAmount(markup.devCredit);
    const { ok } = await atomicCreditUserBalance(
        db,
        markup.devUserId,
        payerBucket,
        creditAmount,
    );
    if (!ok) {
        throw new Error(
            `Dev credit UPDATE affected 0 rows for ${markup.devUserId}`,
        );
    }
    log.debug(
        "Credited {credit} USD to dev {devUserId} {bucket} balance (markup={pct}%)",
        {
            credit: creditAmount,
            devUserId: markup.devUserId,
            bucket: payerBucket,
            pct: (markup.markupRate * 100).toFixed(0),
        },
    );
}

/** Credit the community model owner their reward, into the payer's bucket. */
async function creditCommunityOwner(
    db: DrizzleD1Database,
    reward: CommunityModelRewardResolution,
    payerBucket: Bucket | null,
): Promise<void> {
    if (!payerBucket) {
        throw new Error(
            "Community model reward requires a payer balance bucket",
        );
    }
    const { ok } = await atomicCreditUserBalance(
        db,
        reward.userId,
        payerBucket,
        reward.credit,
    );
    if (!ok) {
        throw new Error(
            `Community model reward UPDATE affected 0 rows for ${reward.userId}`,
        );
    }
    log.debug(
        "Credited {credit} USD to community model owner {userId} {bucket} balance (reward={pct}%)",
        {
            credit: reward.credit,
            userId: reward.userId,
            bucket: payerBucket,
            pct: (reward.rewardRate * 100).toFixed(0),
        },
    );
}

function hasApiKeyBudget(
    balance: number | null | undefined,
): balance is number {
    return typeof balance === "number";
}

/** Debits a budget key for usage that held none of its budget beforehand. */
async function debitApiKeyBudget(
    db: DrizzleD1Database,
    apiKeyId: string,
    amount: number,
): Promise<void> {
    const { ok } = await atomicAdjustApiKeyBalance(db, apiKeyId, amount);
    if (!ok) {
        throw new Error(`API key budget debit affected 0 rows for ${apiKeyId}`);
    }
}

async function settleHeldDebit(
    db: DrizzleD1Database,
    userId: string,
    holdId: string,
    amount: number,
): Promise<Awaited<ReturnType<typeof deductUserBalance>> | undefined> {
    const settled = await settleWalletHold(db, userId, holdId, amount);
    if (!settled) return undefined;
    // Holds are estimates. An account that overruns them repeatedly, or by
    // a lot, is the abuse signal.
    if (amount > settled.held) {
        log.warn(
            "Wallet hold of {held} overrun by user {userId}: charged {amount}",
            { userId, amount, held: settled.held },
        );
    }
    const pack = settled.bucket === "pack";
    return {
        bucket: settled.bucket,
        postDeductionPackBalance: pack ? settled.packBalance : null,
        lastPackPollen: settled.lastPackPollen,
        postDeductionBalance: pack ? settled.packBalance : settled.tierBalance,
    };
}

async function deductUserBalance(
    db: DrizzleD1Database,
    userId: string,
    amount: number,
    modelPaidOnly?: boolean,
    questPollenOnly?: boolean,
): Promise<{
    bucket: Bucket | null;
    postDeductionPackBalance: number | null;
    lastPackPollen: number | null;
    postDeductionBalance: number | null;
}> {
    try {
        const {
            ok,
            bucket,
            packBalance,
            lastPackPollen,
            postDeductionBalance,
        } = await atomicDeductUserBalance(
            db,
            userId,
            amount,
            modelPaidOnly ?? false,
            questPollenOnly ?? false,
        );
        if (!ok) {
            throw new Error(
                `User balance deduction affected 0 rows for ${userId}`,
            );
        }
        const deductionSource = {
            fromTier: bucket === "tier" ? amount : 0,
            fromPack: bucket === "pack" ? amount : 0,
        };

        log.debug(
            "Debited {price} USD from user {userId} (quest credit: -{fromTier}, paid credit: -{fromPack})",
            {
                price: amount,
                userId,
                ...deductionSource,
            },
        );
        return {
            bucket,
            postDeductionPackBalance: bucket === "pack" ? packBalance : null,
            lastPackPollen,
            postDeductionBalance,
        };
    } catch (error) {
        log.error("Failed to decrement user balance for {userId}", {
            userId,
        });
        throw error;
    }
}
