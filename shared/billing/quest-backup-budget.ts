import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { ModelDefinition } from "../registry/registry.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

/**
 * Most that paid-only backups funded by Quest credit may cost us each UTC day,
 * in dollars of provider cost (not the price the caller pays). Each backup
 * sets its wallet hold aside from the day's total before it starts, so
 * requests running at once cannot pass the cap together; settlement then
 * corrects the total to the real cost. Only a backup that costs more than its
 * hold can overshoot.
 */
export const QUEST_BACKUP_DAILY_CAP = 25;

/** A paid-only backup serving a model that accepts Quest credit. */
export const isPaidBackup = (
    served: ModelDefinition | undefined,
    requested: ModelDefinition | undefined,
) => Boolean(served?.fallbackOnly && served.paidOnly && !requested?.paidOnly);

/**
 * Sets `amount` aside from today's Quest backup budget if it still fits.
 * Returns the UTC day it counts on, which its correction must use too.
 */
export async function reserveQuestBackupSpend(
    db: DrizzleD1Database,
    amount: number,
): Promise<string | undefined> {
    const row = await db.get<{ day: string }>(sql`
        INSERT INTO quest_backup_spend (day, amount)
        SELECT date('now'), ROUND(${amount}, ${POLLEN_BILLING_PRECISION})
        WHERE ${amount} <= ${QUEST_BACKUP_DAILY_CAP}
        ON CONFLICT (day) DO UPDATE SET amount = ROUND(amount + excluded.amount, ${POLLEN_BILLING_PRECISION})
        WHERE ROUND(amount + excluded.amount, ${POLLEN_BILLING_PRECISION}) <= ${QUEST_BACKUP_DAILY_CAP}
        RETURNING day`);
    return row?.day;
}

/** Adds `amount` (negative to give some back) to `day`'s total, today by default. */
export async function recordQuestBackupSpend(
    db: DrizzleD1Database,
    amount: number,
    day?: string,
): Promise<void> {
    if (!amount) return;
    await db.run(sql`
        INSERT INTO quest_backup_spend (day, amount)
        VALUES (COALESCE(${day ?? null}, date('now')), ROUND(${amount}, ${POLLEN_BILLING_PRECISION}))
        ON CONFLICT (day) DO UPDATE SET amount = ROUND(amount + excluded.amount, ${POLLEN_BILLING_PRECISION})`);
}
