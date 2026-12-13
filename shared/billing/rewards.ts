import { and, eq, isNull, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type * as schema from "../db/better-auth.ts";
import { rewards, user as userTable } from "../db/better-auth.ts";
import type { Bucket } from "./deduction.ts";
import { POLLEN_BILLING_PRECISION } from "./precision.ts";

export const MAX_REWARD_AMOUNT = 10_000;

/**
 * Idempotency key for a reward one person can earn once. Keyed on the GitHub
 * id, else the Google account id. Both outlive the account row, so a
 * deleted-and-recreated account cannot earn it again.
 */
export function rewardKey(
    questId: string,
    identity: { githubId?: number | null; googleId?: string | null },
): string {
    if (identity.githubId != null) {
        return `quest:${questId}:github:${identity.githubId}`;
    }
    if (identity.googleId)
        return `quest:${questId}:google:${identity.googleId}`;
    throw new Error(`Reward ${questId} requires a GitHub or Google identity`);
}

export interface RecordRewardInput {
    /**
     * Idempotency guard. Must be deterministic for the logical reward so retries
     * never create duplicates; encodes the quest's completion scope, e.g.
     * "quest:{issue}" or rewardKey().
     */
    idempotencyKey: string;
    userId: string;
    amount: number;
    /** Which balance bucket to credit on claim. */
    bucket: Bucket;
    /** Catalog id of the quest that was earned; null for one-off rewards. */
    questId?: string | null;
    /** Quest title, snapshotted so history renders it without a catalog lookup. */
    title: string;
    /** Optional quest link, snapshotted so history renders it directly. */
    url?: string | null;
}

export interface RecordRewardsResult {
    /** Number of newly created pending rewards. */
    recorded: number;
    /** IDs of newly created pending rewards. Duplicate inputs are omitted. */
    rewardIds: string[];
}

export interface ClaimRewardResult {
    claimed: boolean;
    reward: {
        id: string;
        questId: string | null;
        title: string;
        pollenAmount: number;
        balanceBucket: Bucket;
        earnedAt: Date;
        claimedAt: Date | null;
    } | null;
    newBalance: number | null;
}

type AuthDb = DrizzleD1Database<typeof schema>;

function assertRewardAmount(amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_REWARD_AMOUNT) {
        throw new Error(
            `reward amount must be > 0 and <= ${MAX_REWARD_AMOUNT}, got: ${amount}`,
        );
    }
}

/**
 * Records earned rewards without crediting the balance. The unique idempotency key
 * makes scanner retries safe; only claimReward() credits the user's balance.
 */
export async function recordRewards(
    db: AuthDb,
    inputs: RecordRewardInput[],
): Promise<RecordRewardsResult> {
    if (inputs.length === 0) return { recorded: 0, rewardIds: [] };

    const rows = inputs.map((input) => {
        assertRewardAmount(input.amount);
        return {
            id: crypto.randomUUID(),
            idempotencyKey: input.idempotencyKey,
            userId: input.userId,
            questId: input.questId ?? null,
            title: input.title,
            url: input.url ?? null,
            pollenAmount: input.amount,
            balanceBucket: input.bucket,
            // Set earnedAt explicitly so drizzle stores it as Unix seconds
            // (mode:"timestamp"), matching claimedAt and every other timestamp
            // column. Relying on the column default emits milliseconds instead.
            earnedAt: new Date(),
        };
    });

    // Keep each insert as a separate statement so its bound parameter count is
    // independent of the number of rewards. D1 executes the statements in one
    // transactional batch, avoiding extra database round trips.
    const statements = rows.map((row) =>
        db
            .insert(rewards)
            .values(row)
            .onConflictDoNothing({ target: rewards.idempotencyKey }),
    );
    const [firstStatement, ...remainingStatements] = statements;
    if (!firstStatement) return { recorded: 0, rewardIds: [] };

    const results = await db.batch([firstStatement, ...remainingStatements]);
    const rewardIds = rows.flatMap((row, index) => {
        const result = results[index] as D1Result | undefined;
        return result?.meta.changes ? [row.id] : [];
    });

    return {
        recorded: rewardIds.length,
        rewardIds,
    };
}

export interface RecordCappedRewardResult {
    rewardId: string | null;
    reason?: "duplicate" | "exhausted";
}

/**
 * Atomically records a single reward only while total rows for `input.questId`
 * remain below `maxRedemptions`. Prevents concurrent TOCTOU overshoots on
 * capped promo codes while preserving duplicate-redemption detection.
 */
export async function recordCappedReward(
    db: AuthDb,
    input: RecordRewardInput & { questId: string },
    maxRedemptions: number,
): Promise<RecordCappedRewardResult> {
    assertRewardAmount(input.amount);
    if (!Number.isInteger(maxRedemptions) || maxRedemptions <= 0) {
        return { rewardId: null, reason: "exhausted" };
    }
    const id = crypto.randomUUID();
    const earnedAt = Math.floor(Date.now() / 1000);
    const result = (await db.run(sql`
        INSERT INTO rewards (
            id,
            idempotency_key,
            user_id,
            quest_id,
            title,
            url,
            pollen_amount,
            balance_bucket,
            earned_at
        )
        SELECT
            ${id},
            ${input.idempotencyKey},
            ${input.userId},
            ${input.questId},
            ${input.title},
            ${input.url ?? null},
            ${input.amount},
            ${input.bucket},
            ${earnedAt}
        WHERE (SELECT COUNT(*) FROM rewards WHERE quest_id = ${input.questId}) < ${maxRedemptions}
        ON CONFLICT(idempotency_key) DO NOTHING
    `)) as D1Result;

    if (result?.meta?.changes) {
        return { rewardId: id };
    }
    const existing = await db
        .select({ id: rewards.id })
        .from(rewards)
        .where(eq(rewards.idempotencyKey, input.idempotencyKey))
        .limit(1);
    return {
        rewardId: null,
        reason: existing.length > 0 ? "duplicate" : "exhausted",
    };
}

/**
 * Claims one pending reward and credits the chosen balance bucket. The balance
 * update is gated on the preceding `claimed_at IS NULL` update, so retries and
 * double-clicks cannot double-pay. Account restrictions freeze spending, not claims.
 */
export async function claimReward(
    db: AuthDb,
    {
        rewardId,
        userId,
    }: {
        rewardId: string;
        userId: string;
    },
): Promise<ClaimRewardResult> {
    const row = await loadRewardForUser(db, rewardId, userId);
    if (!row) return { claimed: false, reward: null, newBalance: null };
    if (row.claimedAt !== null) {
        return { claimed: false, reward: row, newBalance: null };
    }

    assertRewardAmount(row.pollenAmount);

    const bucketColumn =
        row.balanceBucket === "tier" ? sql`tier_balance` : sql`pack_balance`;
    const claimedAt = new Date();

    const [, updateResult] = await db.batch([
        db
            .update(rewards)
            .set({ claimedAt })
            .where(
                and(
                    eq(rewards.id, rewardId),
                    eq(rewards.userId, userId),
                    isNull(rewards.claimedAt),
                ),
            ),
        db
            .update(userTable)
            .set({
                [`${row.balanceBucket}Balance`]: sql`ROUND(COALESCE(${bucketColumn}, 0) + ${row.pollenAmount}, ${POLLEN_BILLING_PRECISION})`,
            })
            .where(sql`${userTable.id} = ${userId} AND changes() = 1`)
            .returning({ newBalance: bucketColumn }),
    ]);

    const updatedRows =
        (updateResult as Array<{ newBalance: number | null }>) ?? [];
    const claimed = updatedRows.length === 1;
    if (!claimed) {
        const latest = await loadRewardForUser(db, rewardId, userId);
        return { claimed: false, reward: latest, newBalance: null };
    }

    return {
        claimed: true,
        reward: { ...row, claimedAt },
        newBalance: updatedRows[0]?.newBalance ?? null,
    };
}

async function loadRewardForUser(
    db: AuthDb,
    rewardId: string,
    userId: string,
): Promise<ClaimRewardResult["reward"]> {
    const rows = await db
        .select({
            id: rewards.id,
            questId: rewards.questId,
            title: rewards.title,
            pollenAmount: rewards.pollenAmount,
            balanceBucket: rewards.balanceBucket,
            earnedAt: rewards.earnedAt,
            claimedAt: rewards.claimedAt,
        })
        .from(rewards)
        .where(and(eq(rewards.id, rewardId), eq(rewards.userId, userId)))
        .limit(1);

    const row = rows[0];
    if (!row) return null;
    return {
        ...row,
        balanceBucket: row.balanceBucket as Bucket,
    };
}
