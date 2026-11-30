import { and, eq, isNull, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "../db/better-auth.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

const walletHold = sqliteTable("wallet_hold", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    charged: real("charged"),
    resolvedAt: integer("resolved_at"),
});

export type HoldBucket = "tier" | "pack";

const balanceColumn = {
    tier: sql.raw("tier_balance"),
    pack: sql.raw("pack_balance"),
} as const;

const openHeld = (userId: string, bucket: HoldBucket) => sql`COALESCE((
    SELECT SUM(amount) FROM wallet_hold
    WHERE user_id = ${userId} AND bucket = ${bucket} AND charged IS NULL
), 0)`;

/** Each bucket's balance minus its open holds. A restricted account has no Quest funds. */
export async function getWalletAvailability(
    db: DrizzleD1Database,
    userId: string,
): Promise<Record<HoldBucket, number>> {
    const row = await db.get<Record<HoldBucket, number>>(sql`
        SELECT
            CASE WHEN quest_pollen_restricted = 1 THEN 0
                ELSE ROUND(COALESCE(tier_balance, 0) - ${openHeld(userId, "tier")}, ${POLLEN_BILLING_PRECISION})
            END AS tier,
            ROUND(COALESCE(pack_balance, 0) - ${openHeld(userId, "pack")}, ${POLLEN_BILLING_PRECISION}) AS pack
        FROM user WHERE id = ${userId}`);
    return row ?? { tier: 0, pack: 0 };
}

/**
 * Sets `amount` aside only if the bucket still has it after every other open
 * hold. One statement, so concurrent requests on any key, Worker or route
 * cannot all see the same funds.
 */
export async function reserveWalletHold(
    db: DrizzleD1Database,
    hold: { id: string; userId: string; bucket: HoldBucket; amount: number },
): Promise<boolean> {
    const { id, userId, bucket, amount } = hold;
    if (!Number.isFinite(amount) || amount <= 0)
        throw new RangeError(`Invalid wallet hold ${amount}`);
    const questAllowed =
        bucket === "tier"
            ? sql`AND COALESCE(quest_pollen_restricted, 0) = 0`
            : sql``;
    const row = await db.get<{ id: string }>(sql`
        INSERT INTO wallet_hold (id, user_id, bucket, amount)
        SELECT ${id}, id, ${bucket}, ${amount} FROM user
        WHERE id = ${userId} ${questAllowed}
            AND ROUND(COALESCE(${balanceColumn[bucket]}, 0) - ${openHeld(userId, bucket)}, ${POLLEN_BILLING_PRECISION}) >= ${amount}
        ON CONFLICT (id) DO NOTHING
        RETURNING id`);
    return row?.id === id;
}

/** Records a confirmed zero-cost outcome and returns the funds. */
export async function releaseWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
): Promise<void> {
    await db.run(sql`
        UPDATE wallet_hold SET charged = 0, resolved_at = unixepoch()
        WHERE id = ${id} AND user_id = ${userId} AND charged IS NULL`);
}

/**
 * Debits the actual charge from the hold's bucket and closes the hold in one
 * transaction. A repeated settlement finds no open hold and debits nothing.
 */
export async function settleWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
    actual: number,
): Promise<
    | {
          bucket: HoldBucket;
          held: number;
          tierBalance: number | null;
          packBalance: number | null;
          lastPackPollen: number | null;
      }
    | undefined
> {
    if (!Number.isFinite(actual) || actual < 0)
        throw new RangeError(`Invalid wallet hold charge ${actual}`);
    const open = sql`SELECT bucket FROM wallet_hold
        WHERE id = ${id} AND user_id = ${userId} AND charged IS NULL`;
    const debit = (bucket: HoldBucket) => sql`CASE WHEN (${open}) = ${bucket}
        THEN ROUND(COALESCE(${balanceColumn[bucket]}, 0) - ${actual}, ${POLLEN_BILLING_PRECISION})
        ELSE ${balanceColumn[bucket]} END`;
    const [debited] = await db.batch([
        db
            .update(user)
            .set({ tierBalance: debit("tier"), packBalance: debit("pack") })
            .where(and(eq(user.id, userId), sql`EXISTS (${open})`))
            .returning({
                bucket: sql<HoldBucket>`(${open})`,
                held: sql<number>`(SELECT amount FROM wallet_hold WHERE id = ${id})`,
                tierBalance: user.tierBalance,
                packBalance: user.packBalance,
                lastPackPollen: user.lastPackPollen,
            }),
        db
            .update(walletHold)
            .set({ charged: actual, resolvedAt: sql`unixepoch()` })
            .where(
                and(
                    eq(walletHold.id, id),
                    eq(walletHold.userId, userId),
                    isNull(walletHold.charged),
                ),
            ),
    ]);
    return debited[0];
}
