import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "../db/better-auth.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

const walletHold = sqliteTable("wallet_hold", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    bucket: text("bucket").$type<HoldBucket>().notNull(),
    amount: real("amount").notNull(),
    receipt: text("settlement_receipt", { mode: "json" }).$type<{
        attempt: string;
        tierBalance: number | null;
        packBalance: number | null;
        lastPackPollen: number | null;
    }>(),
});

export type HoldBucket = "tier" | "pack";

/**
 * A hold outlives its request only when the Worker or the database fails
 * mid-request. After this long it stops counting, so that money is not locked
 * forever.
 */
const HOLD_TTL_SECONDS = 3600;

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
            AND settlement_receipt IS NULL AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
    ) < ${UNPAID_REQUESTS_AT_ONCE})`;

const balanceColumn = {
    tier: sql.raw("tier_balance"),
    pack: sql.raw("pack_balance"),
} as const;

const held = (userId: string, bucket: HoldBucket) => sql`COALESCE((
    SELECT SUM(amount) FROM wallet_hold
    WHERE user_id = ${userId} AND bucket = ${bucket}
        AND settlement_receipt IS NULL AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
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
 * The same transaction debits the wallet and saves its result on the hold.
 * Only this invocation can recover that result and continue with key budgets,
 * rewards and usage. Request cleanup removes the receipt.
 */
export async function settleWalletHold(
    db: DrizzleD1Database,
    userId: string,
    id: string,
    actual: number,
) {
    if (!Number.isFinite(actual) || actual < 0)
        throw new RangeError(`Invalid wallet hold charge ${actual}`);
    const attempt = crypto.randomUUID();
    const ownHold = and(eq(walletHold.id, id), eq(walletHold.userId, userId));
    const activeBucket = sql`SELECT bucket FROM wallet_hold
        WHERE id = ${id} AND user_id = ${userId} AND settlement_receipt IS NULL`;
    const debit = (
        bucket: HoldBucket,
    ) => sql`CASE WHEN (${activeBucket}) = ${bucket}
        THEN ROUND(COALESCE(${balanceColumn[bucket]}, 0) - ${actual}, ${POLLEN_BILLING_PRECISION})
        ELSE ${balanceColumn[bucket]} END`;

    const resultFields = {
        bucket: walletHold.bucket,
        held: walletHold.amount,
        receipt: walletHold.receipt,
    };
    const settle = async () => {
        const [, rows] = await db.batch([
            db
                .update(user)
                .set({ tierBalance: debit("tier"), packBalance: debit("pack") })
                .where(and(eq(user.id, userId), sql`EXISTS (${activeBucket})`)),
            db
                .update(walletHold)
                .set({
                    receipt: sql`COALESCE(settlement_receipt, (
                        SELECT json_object('attempt', ${attempt},
                            'tierBalance', tier_balance, 'packBalance', pack_balance,
                            'lastPackPollen', last_pack_pollen)
                        FROM user WHERE id = ${userId}
                    ))`,
                })
                .where(
                    and(
                        ownHold,
                        sql`(settlement_receipt IS NULL OR json_extract(settlement_receipt, '$.attempt') = ${attempt})`,
                    ),
                )
                .returning(resultFields),
        ]);
        return rows[0];
    };
    let row: Awaited<ReturnType<typeof settle>> | undefined;
    try {
        row = await settle();
    } catch (error) {
        if (!isTransientD1Error(error)) throw error;
        await new Promise((resolve) =>
            setTimeout(resolve, 500 + Math.random() * 1000),
        );
        try {
            row = await settle();
        } catch (retryError) {
            // The final acknowledgement can also be lost. Read without writing.
            row = await db
                .select(resultFields)
                .from(walletHold)
                .where(ownHold)
                .get();
            if (row?.receipt?.attempt !== attempt) throw retryError;
        }
    }
    if (!row?.receipt) return undefined;
    const { tierBalance, packBalance, lastPackPollen } = row.receipt;
    return {
        bucket: row.bucket,
        held: row.held,
        tierBalance,
        packBalance,
        lastPackPollen,
    };
}

function isTransientD1Error(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return (
        /overloaded|network connection lost|reset|timed? ?out|transient issue|disconnected from primary/i.test(
            error.message,
        ) ||
        (error.cause instanceof Error && isTransientD1Error(error.cause))
    );
}
