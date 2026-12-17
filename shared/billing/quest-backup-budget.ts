import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { ModelDefinition } from "../registry/registry.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

/**
 * Most that paid-only backups funded by Quest credit may cost us each UTC day,
 * in dollars of provider cost (not the price the caller pays). A soft cap:
 * requests that started before it is reached still run and settle. Overshoot
 * is about the requests running at once times their cost, plus realtime
 * sessions, which count only when they end and keep spending until then.
 */
export const QUEST_BACKUP_DAILY_CAP = 10;

/** A paid-only backup serving a model that accepts Quest credit. */
export const isPaidBackup = (
    served: ModelDefinition | undefined,
    requested: ModelDefinition | undefined,
) => Boolean(served?.fallbackOnly && served.paidOnly && !requested?.paidOnly);

/** Whether Quest credit can still fund a paid-only backup today. */
export async function questBackupBudgetLeft(
    db: DrizzleD1Database,
): Promise<boolean> {
    const row = await db.get<{ amount: number }>(
        sql`SELECT amount FROM quest_backup_spend WHERE day = date('now')`,
    );
    return (row?.amount ?? 0) < QUEST_BACKUP_DAILY_CAP;
}

/** Adds a Quest-funded backup's provider cost to today's total. */
export async function recordQuestBackupSpend(
    db: DrizzleD1Database,
    amount: number,
): Promise<void> {
    if (!(amount > 0)) return;
    await db.run(sql`
        INSERT INTO quest_backup_spend (day, amount) VALUES (date('now'), ${amount})
        ON CONFLICT (day) DO UPDATE SET amount = ROUND(amount + excluded.amount, ${POLLEN_BILLING_PRECISION})`);
}
