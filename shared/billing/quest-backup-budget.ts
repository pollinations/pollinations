import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { ModelDefinition } from "../registry/registry.ts";
import {
    QUEST_BACKUP_DAILY_CAP,
    QUEST_BACKUP_HOLD_TTL_SECONDS,
    QUEST_BACKUP_USED_SQL,
} from "./hold-limits.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

/** A paid-only backup serving a model that accepts Quest credit. */
export const isPaidBackup = (
    served: ModelDefinition | undefined,
    requested: ModelDefinition | undefined,
) => Boolean(served?.fallbackOnly && served.paidOnly && !requested?.paidOnly);

/**
 * Sets `amount` aside from today's Quest backup budget if it still fits.
 * Returns the reservation to settle. One statement, so backups starting at
 * once cannot pass the cap together.
 */
export async function reserveQuestBackupSpend(
    db: DrizzleD1Database,
    amount: number,
): Promise<string | undefined> {
    const row = await db.get<{ id: string }>(sql`
        INSERT INTO quest_backup_spend (day, amount)
        SELECT 'hold:' || (unixepoch() + ${QUEST_BACKUP_HOLD_TTL_SECONDS}) || ':' || ${crypto.randomUUID()},
            ROUND(${amount}, ${POLLEN_BILLING_PRECISION})
        WHERE ROUND(${sql.raw(QUEST_BACKUP_USED_SQL)} + ${amount}, ${POLLEN_BILLING_PRECISION}) <= ${QUEST_BACKUP_DAILY_CAP}
        RETURNING day AS id`);
    return row?.id;
}

/** Adds `amount` to today's settled cost. */
export async function recordQuestBackupSpend(
    db: DrizzleD1Database,
    amount: number,
): Promise<void> {
    if (!amount) return;
    await db.run(sql`
        INSERT INTO quest_backup_spend (day, amount)
        VALUES (date('now'), ROUND(${amount}, ${POLLEN_BILLING_PRECISION}))
        ON CONFLICT (day) DO UPDATE SET amount = ROUND(amount + excluded.amount, ${POLLEN_BILLING_PRECISION})`);
}

/**
 * Replaces a reservation with what the backup really cost, also when it has
 * already expired, and clears other expired ones. Cost first: dying in
 * between counts too much until the expiry, never too little.
 */
export async function settleQuestBackupSpend(
    db: DrizzleD1Database,
    id: string,
    cost: number,
): Promise<void> {
    await recordQuestBackupSpend(db, cost);
    await db.run(sql`
        DELETE FROM quest_backup_spend
        WHERE day = ${id} OR (day > 'hold:' AND day <= 'hold:' || unixepoch())`);
}
