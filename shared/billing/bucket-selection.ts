export type UserBalance = {
    tierBalance: number;
    packBalance: number;
    questPollenRestricted?: boolean;
};

export type BalanceBucket = "tier" | "pack";

/**
 * Preflight "can the caller afford this estimate" check. This is intentionally
 * a different question from the authoritative bucket ladder in
 * `atomicDeductUserBalance`: that function chooses *which* bucket to write to
 * when money actually moves; this one only asks whether *enough exists* to let
 * the request proceed before any mutation.
 *
 * The two therefore need not use identical thresholds. This preflight clamps
 * negative estimates to zero, but every request still requires a positive
 * balance in at least one bucket. The write path skips non-positive charges
 * entirely; for a positive actual charge, it uses
 * Quest balance when that bucket covers the charge, otherwise any positive paid
 * balance, and finally debt in the Quest balance when the paid balance is non-positive.
 */
export function canCoverEstimatedCharge(
    balances: UserBalance,
    estimatedCost: number,
    {
        paidOnly,
        reservesFunds,
    }: { paidOnly?: boolean; reservesFunds?: boolean } = {},
): boolean {
    const threshold = Math.max(0, estimatedCost);
    if (paidOnly) {
        // A wallet hold can take the last paid unit. A check alone needs headroom.
        return reservesFunds
            ? balances.packBalance > 0 && balances.packBalance >= threshold
            : balances.packBalance > threshold;
    }

    const tierBalance = balances.questPollenRestricted
        ? 0
        : balances.tierBalance;
    const hasPositiveBalance = tierBalance > 0 || balances.packBalance > 0;
    if (!hasPositiveBalance) return false;

    // Once the wallet has a positive bucket, compare each bucket to the cost.
    return tierBalance >= threshold || balances.packBalance >= threshold;
}
