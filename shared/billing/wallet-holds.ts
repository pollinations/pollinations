import { and, eq, isNotNull, sql } from "drizzle-orm";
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
 * A hold its request never releases stops counting after this long, so that
 * money and request slots come back on their own. A request that runs longer
 * still settles its hold.
 */
export const HOLD_TTL_SECONDS = 1200;

/**
 * Requests an account without a qualifying purchase can run at once, across
 * all its keys. Each running paid request holds one row until it ends; free
 * models hold none and are not counted.
 */
export const UNPAID_REQUESTS_AT_ONCE = 5;

/** At least one unrefunded Stripe purchase of $2 or more lifts the limit. */
const boughtPackSql = (userId: string) => sql`EXISTS (
    SELECT 1 FROM stripe_checkout_credits
    WHERE user_id = ${userId} AND pollen_credited >= 2 AND refund_id IS NULL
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

/**
 * What running holds set aside from a finite API-key budget, which stops
 * counting with the hold. The key's `pollen_balance` drops only at settlement.
 */
export const heldFromKey = (apiKeyId: string, exceptHoldId = "") =>
    sql`COALESCE((
    SELECT SUM(key_amount) FROM wallet_hold
    WHERE api_key_id = ${apiKeyId} AND id != ${exceptHoldId}
        AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
), 0)`;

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
 * Move a live Quest hold in place, keeping its concurrency slot and key budget.
 * A fixed quote must fit in full. An unsized hold can use a smaller paid
 * balance down to its original minimum, just as at admission.
 */
export async function moveWalletHoldToPaid(
    db: DrizzleD1Database,
    userId: string,
    id: string,
    minimum?: number,
): Promise<number | undefined> {
    const target =
        minimum === undefined ? sql`amount` : sql`MIN(amount, pack_balance)`;
    const row = await db.get<{ amount: number }>(sql`
        UPDATE wallet_hold SET bucket = 'pack', amount = ${target}
        FROM user
        WHERE wallet_hold.id = ${id} AND wallet_hold.user_id = ${userId}
            AND user.id = wallet_hold.user_id AND bucket = 'tier'
            AND wallet_hold.created_at > unixepoch() - ${HOLD_TTL_SECONDS}
            AND pack_balance > 0 AND pack_balance >= ${minimum ?? 0}
            AND ROUND(pack_balance - ${held(userId, "pack")}, ${POLLEN_BILLING_PRECISION}) >= ${target}
        RETURNING amount`);
    return row?.amount;
}

/**
 * Raises a running hold to `amount` if its bucket still has that much after
 * every other hold, for a session that spends as it goes. Raising restarts the
 * hold's HOLD_TTL_SECONDS, so a long session keeps counting. The key budget
 * the hold set aside must still be there too: once the hold stopped counting,
 * other requests may have taken it.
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
        AND COALESCE((
            SELECT ROUND(pollen_balance - COALESCE((
                SELECT SUM(other.key_amount) FROM wallet_hold other
                WHERE other.api_key_id = wallet_hold.api_key_id
                    AND other.id != ${id}
                    AND other.created_at > unixepoch() - ${HOLD_TTL_SECONDS}
            ), 0), ${POLLEN_BILLING_PRECISION})
            FROM apikey WHERE apikey.id = wallet_hold.api_key_id
                AND pollen_balance IS NOT NULL
        ), key_amount) >= key_amount
        RETURNING id`);
    return row?.id === id;
}

/**
 * Restarts a hold's HOLD_TTL_SECONDS while its charge is still pending, wallet
 * and key amounts alike. The money is already spent, so unlike raiseWalletHold
 * this never refuses: a balance other charges have since lowered must keep
 * counting it. A hold already settled is not brought back.
 */
export async function renewWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
): Promise<void> {
    await db.run(sql`
        UPDATE wallet_hold SET created_at = unixepoch()
        WHERE id = ${id} AND user_id = ${userId}`);
}

/**
 * Sets up to `amount` of the key's budget aside on a running hold, replacing
 * what it set aside before: all the key has left after every other hold, if
 * that is more than nothing and at least `atLeast`. One statement, so
 * requests running at once cannot spend more than the key has. Returns what
 * it set aside, or undefined when the key has too little left or no budget.
 */
export async function reserveKeyHold(
    db: DrizzleD1Database,
    hold: { id: string; apiKeyId: string; amount: number; atLeast: number },
): Promise<number | undefined> {
    const { id, apiKeyId, amount, atLeast } = hold;
    if (!(atLeast >= 0 && atLeast <= amount && Number.isFinite(amount)))
        throw new RangeError(`Invalid key hold ${atLeast} to ${amount}`);
    const left = sql`(
        SELECT ROUND(pollen_balance - ${heldFromKey(apiKeyId, id)}, ${POLLEN_BILLING_PRECISION})
        FROM apikey WHERE apikey.id = ${apiKeyId} AND pollen_balance IS NOT NULL
    )`;
    const row = await db.get<{ keyAmount: number }>(sql`
        UPDATE wallet_hold
        SET api_key_id = ${apiKeyId}, key_amount = MIN(${amount}, ${left})
        WHERE id = ${id} AND ${left} >= ${atLeast} AND ${left} > 0
        RETURNING key_amount AS keyAmount`);
    return row?.keyAmount;
}

/**
 * A finite key budget and what it has left after every running hold, or
 * undefined when the key has no budget.
 */
export async function keyBudgetLeft(
    db: DrizzleD1Database,
    apiKeyId: string,
): Promise<{ budget: number; left: number } | undefined> {
    return await db.get<{ budget: number; left: number }>(sql`
        SELECT pollen_balance AS budget,
            ROUND(pollen_balance - ${heldFromKey(apiKeyId)}, ${POLLEN_BILLING_PRECISION}) AS left
        FROM apikey WHERE id = ${apiKeyId} AND pollen_balance IS NOT NULL`);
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

/**
 * Gives a hold's money and key budget back. False for a hold already settled or
 * released: there is nothing left to give back.
 */
export async function releaseWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
): Promise<boolean> {
    const released = await db
        .delete(walletHold)
        .where(and(eq(walletHold.id, id), eq(walletHold.userId, userId)))
        .returning({ id: walletHold.id });
    return released.length > 0;
}

/**
 * Debits the actual charge from the hold's bucket, and from the budget of the
 * key it set aside budget from, and removes the hold in one transaction. A
 * repeated settlement finds no hold and debits nothing.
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
    const hold = (column: "bucket" | "amount" | "api_key_id") =>
        sql`SELECT ${sql.raw(column)} FROM wallet_hold
            WHERE id = ${id} AND user_id = ${userId}`;
    const debit = (
        bucket: HoldBucket,
    ) => sql`CASE WHEN (${hold("bucket")}) = ${bucket}
        THEN ROUND(COALESCE(${balanceColumn[bucket]}, 0) - ${actual}, ${POLLEN_BILLING_PRECISION})
        ELSE ${balanceColumn[bucket]} END`;
    const [debited] = await db.batch([
        db
            .update(user)
            .set({ tierBalance: debit("tier"), packBalance: debit("pack") })
            .where(and(eq(user.id, userId), sql`EXISTS (${hold("bucket")})`))
            .returning({
                bucket: sql<HoldBucket>`(${hold("bucket")})`,
                held: sql<number>`(${hold("amount")})`,
                tierBalance: user.tierBalance,
                packBalance: user.packBalance,
                lastPackPollen: user.lastPackPollen,
            }),
        db
            .update(apikey)
            .set({
                pollenBalance: sql`ROUND(${apikey.pollenBalance} - ${actual}, ${POLLEN_BILLING_PRECISION})`,
            })
            .where(
                and(
                    eq(apikey.id, sql`(${hold("api_key_id")})`),
                    isNotNull(apikey.pollenBalance),
                ),
            ),
        db
            .delete(walletHold)
            .where(and(eq(walletHold.id, id), eq(walletHold.userId, userId))),
    ]);
    return debited[0];
}
