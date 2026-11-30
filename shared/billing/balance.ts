import { eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { user as userTable } from "../db/better-auth.ts";
import type { BalanceBucket, UserBalance } from "./bucket-selection.ts";

export type { UserBalance } from "./bucket-selection.ts";

export type BalanceCheckResult = {
    textFunding?: { quest: boolean; paid: boolean };
    forcePaid?: boolean;
    questDailyExhausted?: boolean;
    selectedMeterId: string;
    selectedMeterSlug: string;
    balances: Record<string, number>;
};

export async function getUserBalance(
    db: DrizzleD1Database,
    userId: string,
): Promise<UserBalance> {
    const users = await db
        .select({
            tierBalance: userTable.tierBalance,
            packBalance: userTable.packBalance,
            questPollenRestricted: userTable.questPollenRestricted,
            allowPaidOverflow: userTable.allowPaidOverflow,
            questSpentToday: sql<number>`CASE WHEN ${userTable.questSpendUtcDay} = date('now')
                THEN ${userTable.questSpendToday} ELSE 0 END`,
        })
        .from(userTable)
        .where(eq(userTable.id, userId))
        .limit(1);

    const user = users[0];
    return {
        tierBalance: user?.tierBalance ?? 0,
        packBalance: user?.packBalance ?? 0,
        ...(user?.allowPaidOverflow ? { allowPaidOverflow: true } : {}),
        ...(user?.questSpentToday
            ? { questSpentToday: user.questSpentToday }
            : {}),
        ...(user?.questPollenRestricted ? { questPollenRestricted: true } : {}),
    };
}

/**
 * Get the total positive balance across relevant buckets.
 * For paid-only models: pack only.
 */
export function getAvailableBalance(
    balances: UserBalance,
    isPaidOnly = false,
): number {
    if (isPaidOnly || balances.questPollenRestricted) {
        return Math.max(0, balances.packBalance);
    }
    return (
        Math.max(0, balances.tierBalance) + Math.max(0, balances.packBalance)
    );
}

/**
 * Map a deduction bucket to its meter id/slug pair. The balances sub-object
 * differs per call site, so this returns only the id/slug pair.
 */
export function payerBucketToMeter(bucket: BalanceBucket): {
    selectedMeterId: string;
    selectedMeterSlug: "v1:meter:tier" | "v1:meter:pack";
} {
    return {
        selectedMeterId: `local:${bucket}`,
        selectedMeterSlug:
            bucket === "tier" ? "v1:meter:tier" : "v1:meter:pack",
    };
}

export function createBalanceCheckResult(
    balances: UserBalance,
    isPaidOnly = false,
): BalanceCheckResult {
    isPaidOnly ||= balances.questPollenRestricted === true;
    // Which bucket the charge is expected to land in, for the reported meter.
    // The authoritative choice is the SQL ladder in atomicDeductUserBalance.
    const source: BalanceBucket = isPaidOnly
        ? "pack"
        : balances.tierBalance > 0
          ? "tier"
          : "pack";
    return {
        ...payerBucketToMeter(source),
        balances: {
            "v1:meter:tier": isPaidOnly ? 0 : balances.tierBalance,
            "v1:meter:pack": balances.packBalance,
        },
    };
}
