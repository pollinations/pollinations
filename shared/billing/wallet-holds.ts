import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { apikey, user } from "../db/better-auth.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

const walletHold = sqliteTable("wallet_hold", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
});

export type HoldBucket = "tier" | "pack";

/**
 * A hold outlives its request only when the Worker or the database fails
 * mid-request. After this long it stops counting, so that money is not locked
 * forever.
 */
export const HOLD_TTL_SECONDS = 3600;

/**
 * Requests an account that has never bought a pack can run at once, across
 * all its keys. Each running paid request holds one row until it ends; free
 * models hold none and are not counted.
 */
export const UNPAID_REQUESTS_AT_ONCE = 5;

/** One completed Stripe pack purchase of $2 or more lifts the limit for good. */
const boughtPackSql = (userId: string) => sql`EXISTS (
    SELECT 1 FROM stripe_checkout_credits
    WHERE user_id = ${userId} AND pollen_credited >= 2
)`;

const withinRequestLimit = (userId: string) => sql`(${boughtPackSql(userId)}
    OR (SELECT COUNT(*) FROM wallet_hold
        WHERE user_id = ${userId}
            AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
    ) < ${UNPAID_REQUESTS_AT_ONCE})`;

const balanceColumn = {
    tier: sql.raw("tier_balance"),
    pack: sql.raw("pack_balance"),
} as const;

const held = (userId: string, bucket: HoldBucket) => sql`COALESCE((
    SELECT SUM(amount) FROM wallet_hold
    WHERE user_id = ${userId} AND bucket = ${bucket}
        AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
), 0)`;

/**
 * Sets `amount` aside only if the bucket still has it after every other hold,
 * and the account is within its request limit. One statement, so concurrent
 * requests on any key, Worker or route cannot all see the same funds or slots.
 * A restricted account has no Quest funds.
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
            AND ROUND(COALESCE(${balanceColumn[bucket]}, 0) - ${held(userId, bucket)}, ${POLLEN_BILLING_PRECISION}) >= ${amount}
            AND ${withinRequestLimit(userId)}
        ON CONFLICT (id) DO NOTHING
        RETURNING id`);
    return row?.id === id;
}

/**
 * Raises a running hold to `amount` if its bucket still has that much after
 * every other hold, for a session that spends as it goes. Raising restarts the
 * hold's hour, so a long session keeps counting.
 */
export async function raiseWalletHold(
    db: DrizzleD1Database,
    hold: { id: string; userId: string; bucket: HoldBucket; amount: number },
): Promise<boolean> {
    const { id, userId, bucket, amount } = hold;
    if (!Number.isFinite(amount) || amount <= 0)
        throw new RangeError(`Invalid wallet hold ${amount}`);
    const row = await db.get<{ id: string }>(sql`
        UPDATE wallet_hold SET amount = ${amount}, created_at = unixepoch()
        WHERE id = ${id} AND user_id = ${userId} AND (
            SELECT ROUND(COALESCE(${balanceColumn[bucket]}, 0) - COALESCE((
                SELECT SUM(other.amount) FROM wallet_hold other
                WHERE other.user_id = ${userId} AND other.bucket = ${bucket}
                    AND other.id != ${id}
                    AND other.created_at > unixepoch() - ${HOLD_TTL_SECONDS}
            ), 0), ${POLLEN_BILLING_PRECISION})
            FROM user WHERE user.id = ${userId}
        ) >= ${amount}
        RETURNING id`);
    return row?.id === id;
}

/** Whether a refused hold hit the request limit rather than the balance. */
export async function atRequestLimit(
    db: DrizzleD1Database,
    userId: string,
): Promise<boolean> {
    const row = await db.get<{ limited: number }>(
        sql`SELECT NOT ${withinRequestLimit(userId)} AS limited`,
    );
    return Boolean(row?.limited);
}

/** Whether the account has bought a pack, which lifts the request limit. */
export async function hasBoughtPack(
    db: DrizzleD1Database,
    userId: string,
): Promise<boolean> {
    const row = await db.get<{ bought: number }>(
        sql`SELECT ${boughtPackSql(userId)} AS bought`,
    );
    return Boolean(row?.bought);
}

/** Gives a hold's money back. A hold already settled or released is a no-op. */
export async function releaseWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
): Promise<void> {
    await db
        .delete(walletHold)
        .where(and(eq(walletHold.id, id), eq(walletHold.userId, userId)));
}

/**
 * Debits the actual charge from the hold's bucket and removes the hold in one
 * transaction. A repeated settlement finds no hold and debits nothing.
 */
export async function settleWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
    actual: number,
    cappedKeyId?: string,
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
    const hold = (column: "bucket" | "amount") =>
        sql`SELECT ${sql.raw(column)} FROM wallet_hold
            WHERE id = ${id} AND user_id = ${userId}`;
    const debit = (
        bucket: HoldBucket,
    ) => sql`CASE WHEN (${hold("bucket")}) = ${bucket}
        THEN ROUND(COALESCE(${balanceColumn[bucket]}, 0) - ${actual}, ${POLLEN_BILLING_PRECISION})
        ELSE ${balanceColumn[bucket]} END`;
    // A scan is settled independently of the generation reservation. Check
    // the live key budget and debit it in the same transaction as the wallet.
    const exists = sql`EXISTS (${hold("bucket")})`;
    const keyCanPay = cappedKeyId
        ? sql`EXISTS (SELECT 1 FROM apikey WHERE id = ${cappedKeyId}
                AND (pollen_balance IS NULL OR pollen_balance >= ${actual}))`
        : undefined;
    const [debited] = await db.batch([
        db
            .update(user)
            .set({ tierBalance: debit("tier"), packBalance: debit("pack") })
            .where(and(eq(user.id, userId), exists, keyCanPay))
            .returning({
                bucket: sql<HoldBucket>`(${hold("bucket")})`,
                held: sql<number>`(${hold("amount")})`,
                tierBalance: user.tierBalance,
                packBalance: user.packBalance,
                lastPackPollen: user.lastPackPollen,
            }),
        ...(cappedKeyId
            ? [
                  db
                      .update(apikey)
                      .set({
                          pollenBalance: sql`ROUND(pollen_balance - ${actual}, ${POLLEN_BILLING_PRECISION})`,
                      })
                      .where(
                          and(eq(apikey.id, cappedKeyId), exists, keyCanPay),
                      ),
              ]
            : []),
        db
            .delete(walletHold)
            .where(and(eq(walletHold.id, id), eq(walletHold.userId, userId))),
    ]);
    return debited[0];
}
