import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import {
    account as accountTable,
    apikey as apikeyTable,
    communityEndpoint,
    user as userTable,
    verification,
} from "@shared/db/better-auth.ts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

// Both accounts must have signed in this recently: the one that starts the
// merge, and the one signed in to finish it.
export const MERGE_FRESH_MS = 10 * 60 * 1000;
export const MERGE_TICKET_COOKIE = "account_merge";
const TICKET_PREFIX = "account-merge:";

/**
 * Every column that holds a user id, and what a merge does with it. The
 * absorbed account's rows move to the surviving account, or are deleted where
 * they are credentials the user simply signs in to again. Columns handled by
 * hand in `mergeStatements` are listed so the schema test sees them all.
 */
export const MOVED_COLUMNS = [
    ["account", "user_id"],
    ["apikey", "user_id"],
    ["stripe_checkout_credits", "user_id"],
    ["stripe_auto_top_up_attempt", "user_id"],
    ["polar_checkout_credits", "user_id"],
    ["stripe_card_fingerprint_attempt", "user_id"],
    ["media_item", "owner_user_id"],
    ["media_extension", "owner_user_id"],
    ["oauth_client", "user_id"],
    ["oauth_client", "reference_id"],
    ["community_endpoint", "owner_user_id"],
    ["x402_key_purchase", "user_id"],
    ["site", "user_id"],
    ["azure_sandbox", "user_id"],
    ["account_action_cooldown", "user_id"],
    ["user", "referred_by"],
] as const;
export const DELETED_COLUMNS = [
    ["device_code", "user_id"],
    ["oauth_access_token", "user_id"],
    ["oauth_access_token", "reference_id"],
    ["oauth_refresh_token", "user_id"],
    ["oauth_refresh_token", "reference_id"],
    ["oauth_consent", "user_id"],
    ["oauth_consent", "reference_id"],
    ["account_action_cooldown", "user_id"],
] as const;
export const HANDLED_COLUMNS = [
    // The current session moves; the absorbed account's others end.
    ["session", "user_id"],
    // Unclaimed rewards for a quest the survivor has stay behind.
    ["rewards", "user_id"],
    // A merge waits for in-flight requests: a hold blocks it.
    ["wallet_hold", "user_id"],
] as const;

export type MergeAccount = {
    id: string;
    email: string;
    name: string;
    createdAt: Date;
    githubUsername: string | null;
    questBalance: number;
    paidBalance: number;
    keys: number;
    logins: string[];
};

export type MergePlan = {
    survivor: MergeAccount;
    absorbed: MergeAccount;
    /** Why the merge needs support; empty when it can run. */
    blockers: string[];
};

type Db = ReturnType<typeof drizzle>;

async function loadAccount(db: Db, id: string) {
    const row = await db
        .select()
        .from(userTable)
        .where(eq(userTable.id, id))
        .get();
    if (!row) return null;
    const [logins, [keys]] = await Promise.all([
        db
            .select({ providerId: accountTable.providerId })
            .from(accountTable)
            .where(eq(accountTable.userId, id)),
        db
            .select({ count: sql<number>`count(*)` })
            .from(apikeyTable)
            .where(eq(apikeyTable.referenceId, id)),
    ]);
    return {
        row,
        summary: {
            id: row.id,
            email: row.email,
            name: row.name,
            createdAt: row.createdAt,
            githubUsername: row.githubUsername,
            questBalance: row.tierBalance ?? 0,
            paidBalance: row.packBalance ?? 0,
            keys: keys?.count ?? 0,
            logins: logins.map((l) => l.providerId).sort(),
        } satisfies MergeAccount,
    };
}

/** What merging the two accounts would do, without changing anything. */
export async function planMerge(
    d1: D1Database,
    firstId: string,
    secondId: string,
): Promise<MergePlan | null> {
    const db = drizzle(d1);
    const [first, second] = await Promise.all([
        loadAccount(db, firstId),
        loadAccount(db, secondId),
    ]);
    if (!first || !second || firstId === secondId) return null;
    // The older account keeps its id, member date and history.
    const [survivor, absorbed] =
        first.row.createdAt <= second.row.createdAt
            ? [first, second]
            : [second, first];
    const both = [survivor, absorbed];
    const blockers: string[] = [];
    if (both.some(({ row }) => row.mergedIntoUserId))
        blockers.push("One of these accounts was already merged.");
    if (both.some(({ row }) => row.banned))
        blockers.push("One of these accounts is suspended.");
    if (both.some(({ row }) => row.role && row.role !== "user"))
        blockers.push("Accounts with team access are merged by support.");
    if (both.every(({ row }) => row.githubId != null))
        blockers.push("Both accounts have a GitHub login.");
    if (both.every(({ summary }) => summary.logins.includes("discord")))
        blockers.push("Both accounts have a Discord connection.");
    if (both.every(({ row }) => row.stripeCustomerId))
        blockers.push("Both accounts have saved payment details.");
    const [holds, clashes] = await Promise.all([
        d1
            .prepare("SELECT count(*) AS n FROM wallet_hold WHERE user_id = ?")
            .bind(absorbed.row.id)
            .first<{ n: number }>(),
        db
            .select({ name: communityEndpoint.name })
            .from(communityEndpoint)
            .where(
                and(
                    eq(communityEndpoint.ownerUserId, absorbed.row.id),
                    inArray(
                        communityEndpoint.name,
                        db
                            .select({ name: communityEndpoint.name })
                            .from(communityEndpoint)
                            .where(
                                eq(
                                    communityEndpoint.ownerUserId,
                                    survivor.row.id,
                                ),
                            ),
                    ),
                ),
            ),
    ]);
    if (holds?.n)
        blockers.push(
            "A request is still running on one account. Try again in a minute.",
        );
    if (clashes.length)
        blockers.push("Both accounts have a community model with one name.");
    return {
        survivor: survivor.summary,
        absorbed: absorbed.summary,
        blockers,
    };
}

/**
 * Merges in one D1 batch, so it applies completely or not at all. Every
 * statement is guarded by the absorbed account not being merged yet, so a
 * repeated confirm changes nothing.
 */
export async function executeMerge(
    d1: D1Database,
    plan: MergePlan,
    currentSessionId: string,
): Promise<boolean> {
    const db = drizzle(d1);
    const survivor = plan.survivor.id;
    const absorbed = plan.absorbed.id;
    // GitHub and the Stripe customer are unique, so they move in two steps.
    const moving = await db
        .select({
            githubId: userTable.githubId,
            githubUsername: userTable.githubUsername,
            stripeCustomerId: userTable.stripeCustomerId,
        })
        .from(userTable)
        .where(eq(userTable.id, absorbed))
        .get();
    if (!moving) return false;
    const pending = `EXISTS (SELECT 1 FROM user WHERE id = ?2 AND merged_into_user_id IS NULL)`;
    const add = (column: string) =>
        `${column} = ROUND(COALESCE(${column}, 0) + COALESCE((SELECT ${column} FROM user WHERE id = ?2), 0), ${POLLEN_BILLING_PRECISION})`;
    const statements = [
        d1
            .prepare(
                `UPDATE user SET ${add("tier_balance")}, ${add("pack_balance")},
                quest_pollen_restricted = CASE
                    WHEN (SELECT quest_pollen_restricted FROM user WHERE id = ?2) = 1 THEN 1
                    ELSE quest_pollen_restricted END,
                auto_top_up_enabled = CASE WHEN stripe_customer_id IS NULL
                    THEN (SELECT auto_top_up_enabled FROM user WHERE id = ?2)
                    ELSE auto_top_up_enabled END,
                auto_top_up_amount_usd = CASE WHEN stripe_customer_id IS NULL
                    THEN (SELECT auto_top_up_amount_usd FROM user WHERE id = ?2)
                    ELSE auto_top_up_amount_usd END
                WHERE id = ?1 AND ${pending}`,
            )
            .bind(survivor, absorbed),
        // Moves rows before the archive below makes the guard false.
        ...MOVED_COLUMNS.map(([table, column]) =>
            d1
                .prepare(
                    `UPDATE OR IGNORE ${table} SET ${column} = ?1 WHERE ${column} = ?2 AND ${pending}`,
                )
                .bind(survivor, absorbed),
        ),
        d1
            .prepare(
                `UPDATE rewards SET user_id = ?1 WHERE user_id = ?2 AND ${pending}
                AND NOT (claimed_at IS NULL AND quest_id IN (
                    SELECT quest_id FROM rewards WHERE user_id = ?1 AND quest_id IS NOT NULL))`,
            )
            .bind(survivor, absorbed),
        d1
            .prepare(
                `UPDATE session SET user_id = ?1 WHERE id = ?3 AND user_id = ?2 AND ${pending}`,
            )
            .bind(survivor, absorbed, currentSessionId),
        ...[...DELETED_COLUMNS, ["session", "user_id"]].map(([table, column]) =>
            d1
                .prepare(
                    `DELETE FROM ${table} WHERE ${column} = ?2 AND ${pending}`,
                )
                .bind(survivor, absorbed),
        ),
        // Archived: no balance, logins or unique ids, and an email no sign-in
        // can match, so a later sign-up never lands in it.
        d1
            .prepare(
                `UPDATE user SET tier_balance = 0, pack_balance = 0,
                github_id = NULL, github_username = NULL, stripe_customer_id = NULL,
                auto_top_up_enabled = 0, email = ?3,
                merged_into_user_id = ?1, merged_at = ?4
                WHERE id = ?2 AND merged_into_user_id IS NULL`,
            )
            .bind(survivor, absorbed, `merged.${absorbed}@invalid`, Date.now()),
        d1
            .prepare(
                `UPDATE user SET
                github_id = COALESCE(github_id, ?2),
                github_username = COALESCE(github_username, ?3),
                stripe_customer_id = COALESCE(stripe_customer_id, ?4),
                referred_by = NULLIF(referred_by, ?1)
                WHERE id = ?1`,
            )
            .bind(
                survivor,
                moving.githubId,
                moving.githubUsername,
                moving.stripeCustomerId,
            ),
        d1
            .prepare(
                "DELETE FROM verification WHERE value IN (?1, ?2) AND identifier LIKE ?3",
            )
            .bind(survivor, absorbed, `${TICKET_PREFIX}%`),
    ];
    const results = await d1.batch(statements);
    return (results[0].meta.changes ?? 0) === 1;
}

/** Remembers which account started a merge, for the next sign-in. */
export async function createMergeTicket(
    d1: D1Database,
    userId: string,
): Promise<string> {
    const ticket = crypto.randomUUID();
    await drizzle(d1)
        .insert(verification)
        .values({
            id: crypto.randomUUID(),
            identifier: `${TICKET_PREFIX}${ticket}`,
            value: userId,
            expiresAt: new Date(Date.now() + MERGE_FRESH_MS),
        });
    return ticket;
}

/** The account that started the merge, while its ticket is fresh. */
export async function readMergeTicket(
    d1: D1Database,
    ticket: string | undefined,
): Promise<string | null> {
    if (!ticket) return null;
    const row = await drizzle(d1)
        .select({
            value: verification.value,
            expiresAt: verification.expiresAt,
        })
        .from(verification)
        .where(eq(verification.identifier, `${TICKET_PREFIX}${ticket}`))
        .get();
    return row && row.expiresAt.getTime() > Date.now() ? row.value : null;
}

/** Payments started on a merged account credit the account it joined. */
export async function resolveMergedUser(
    d1: D1Database,
    userId: string,
): Promise<string> {
    const row = await d1
        .prepare("SELECT merged_into_user_id AS target FROM user WHERE id = ?")
        .bind(userId)
        .first<{ target: string | null }>();
    return row?.target ?? userId;
}
