import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { ModelDefinition } from "../registry/registry.ts";

/**
 * Most Quest credit may spend on paid-only backups each UTC day, in dollars.
 * A soft cap: requests already running when it is reached still settle.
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

/** Adds what Quest credit paid for a backup to today's spend. */
export async function recordQuestBackupSpend(
    db: DrizzleD1Database,
    amount: number,
): Promise<void> {
    if (!(amount > 0)) return;
    await db.run(sql`
        INSERT INTO quest_backup_spend (day, amount) VALUES (date('now'), ${amount})
        ON CONFLICT (day) DO UPDATE SET amount = amount + excluded.amount`);
}
