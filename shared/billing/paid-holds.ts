import { and, eq, isNull, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "../db/better-auth.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

const holds = sqliteTable("paid_wallet_hold", {
    requestId: text("request_id").primaryKey(),
    userId: text("user_id").notNull(),
    amount: real("amount").notNull(),
    charged: real("charged"),
});

/** An explicit client-side refusal confirms there is no provider work to charge.
 * Timeouts and server/gateway failures leave the outcome unknown. */
export function isDefinitePaidRefusal(status: number) {
    return status >= 400 && status < 500 && status !== 408 && status !== 499;
}

const activePaidHeld = sql<number>`COALESCE((SELECT SUM(amount) FROM paid_wallet_hold
    WHERE user_id = user.id AND charged IS NULL), 0)`;

export async function getPaidWalletAvailability(
    db: DrizzleD1Database,
    userId: string,
) {
    const row = await db.get<{
        available: number;
        held: number;
        balance: number;
    }>(sql`
        SELECT COALESCE(pack_balance,0) AS balance, MAX(0, ROUND(COALESCE(pack_balance,0) - ${activePaidHeld}, ${POLLEN_BILLING_PRECISION})) AS available,
               ${activePaidHeld} AS held
        FROM user WHERE id = ${userId}`);
    return row ?? { balance: 0, available: 0, held: 0 };
}

/** One conditional D1 write serializes admissions across all keys, regions, and routes. */
export async function reservePaidWallet(
    db: DrizzleD1Database,
    userId: string,
    requestId: string,
    amount: number,
) {
    if (!Number.isFinite(amount) || amount <= 0)
        throw new Error("Invalid Paid wallet hold");
    const row = await db.get<{ amount: number }>(sql`
        INSERT INTO paid_wallet_hold(request_id,user_id,amount)
        SELECT ${requestId}, id, ${amount} FROM user
        WHERE id = ${userId} AND ROUND(COALESCE(pack_balance,0) - COALESCE((
            SELECT SUM(amount) FROM paid_wallet_hold
            WHERE user_id = ${userId} AND request_id != ${requestId} AND charged IS NULL
        ),0), ${POLLEN_BILLING_PRECISION}) >= ${amount}
        ON CONFLICT(request_id) DO UPDATE SET amount = MAX(paid_wallet_hold.amount, excluded.amount)
        WHERE paid_wallet_hold.user_id = excluded.user_id AND paid_wallet_hold.charged IS NULL
        RETURNING amount`);
    return row?.amount;
}

export async function releasePaidWallet(
    db: DrizzleD1Database,
    userId: string,
    requestId: string,
) {
    await db
        .update(holds)
        .set({ charged: 0 })
        .where(
            and(
                eq(holds.userId, userId),
                eq(holds.requestId, requestId),
                isNull(holds.charged),
            ),
        );
}

/** Both writes commit together. A retried terminal callback never debits again. */
export async function settlePaidWallet(
    db: DrizzleD1Database,
    userId: string,
    requestId: string,
    actual: number,
) {
    if (!Number.isFinite(actual) || actual < 0)
        throw new Error("Invalid Paid wallet debit");
    const active = and(
        eq(holds.userId, userId),
        eq(holds.requestId, requestId),
        isNull(holds.charged),
    );
    const [debits] = await db.batch([
        db
            .update(user)
            .set({
                packBalance: sql`ROUND(COALESCE(pack_balance,0)-${actual},${POLLEN_BILLING_PRECISION})`,
            })
            .where(
                and(
                    eq(user.id, userId),
                    sql`EXISTS (SELECT 1 FROM paid_wallet_hold WHERE request_id = ${requestId} AND user_id = ${userId} AND charged IS NULL)`,
                ),
            )
            .returning({
                packBalance: user.packBalance,
                lastPackPollen: user.lastPackPollen,
            }),
        db.update(holds).set({ charged: actual }).where(active),
    ]);
    return debits[0];
}
