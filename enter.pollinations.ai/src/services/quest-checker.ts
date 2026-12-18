import { getLogger } from "@logtape/logtape";
import {
    claimReward,
    recordRewards,
    rewardKey,
} from "@shared/billing/rewards.ts";
import * as schema from "@shared/db/better-auth.ts";
import { and, eq, isNull, or, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { QUEST_GROUPS } from "./quests/index.ts";
import {
    type QuestEvaluation,
    type QuestEvaluationContext,
    type QuestGroup,
    type QuestProgress,
    type QuestUser,
    toReward,
} from "./quests/types.ts";

const log = getLogger(["enter", "quest-checker"]);
const AUTO_CLAIM_QUEST_ID = "first_api_key";

type QuestEvaluationSourceResult = QuestEvaluation & {
    error?: string;
};

export type QuestCheckResult = {
    success: boolean;
    recorded: number;
    rewardIds: string[];
    progress: QuestProgress[];
};

export async function checkQuestsForUser(
    env: CloudflareBindings,
    userId: string,
    groups: QuestGroup[] = QUEST_GROUPS,
): Promise<QuestCheckResult> {
    const db = drizzle(env.DB, { schema });
    log.info("QUEST_CHECK_START: userId={userId} groups={groups}", {
        userId,
        groups: groups.map((group) => group.id),
    });

    const user = await loadQuestUser(db, userId);
    if (!user) {
        log.warn("QUEST_CHECK_USER_NOT_FOUND: userId={userId}", { userId });
        throw new Error(`Quest user not found: ${userId}`);
    }
    log.info(
        "QUEST_CHECK_USER_LOADED: userId={userId} githubId={githubId} githubUsername={githubUsername}",
        {
            userId: user.id,
            githubId: user.githubId,
            githubUsername: user.githubUsername,
        },
    );

    const ctx: QuestEvaluationContext = { db, env };
    const sourceResults = await Promise.all(
        groups.map((group) => evaluateGroup(ctx, group, user)),
    );
    const candidates = sourceResults.flatMap((entry) => entry.proposals);
    // The unique key covers the primary sign-in. Another linked Google
    // account may also have earned the quest before its account was deleted.
    let linked: SQL | undefined;
    if (identityCount(user) > 1) {
        const ids = candidates
            .filter(
                ({ quest, idempotencyKey }) =>
                    !idempotencyKey &&
                    quest.scope === "perUser" &&
                    !quest.repeatable,
            )
            .map(({ quest }) => quest.id);
        linked = matchesRewardKeys(user, ids);
    }
    const { rewards } = schema;
    const rows = await db
        .select({ questId: rewards.questId })
        .from(rewards)
        .where(or(eq(rewards.userId, user.id), linked));
    const earned = new Set(rows.map((row) => row.questId));
    const proposals = candidates.filter(
        (proposal) =>
            proposal.idempotencyKey ||
            proposal.quest.scope === "once" ||
            !earned.has(proposal.quest.id),
    );
    const rewardInputs = proposals.map((proposal) => toReward(proposal, user));
    log.info(
        "QUEST_CHECK_PROPOSALS: userId={userId} count={count} proposals={proposals}",
        {
            userId: user.id,
            count: rewardInputs.length,
            proposals: rewardInputs.map((r) => ({
                questId: r.questId,
                amount: r.amount,
                bucket: r.bucket,
                idempotencyKey: r.idempotencyKey,
            })),
        },
    );

    const recorded = await recordRewards(ctx.db, rewardInputs);
    if (proposals.some(({ quest }) => quest.id === AUTO_CLAIM_QUEST_ID)) {
        const pending = await ctx.db
            .select({ id: schema.rewards.id })
            .from(schema.rewards)
            .where(
                and(
                    eq(schema.rewards.userId, user.id),
                    isNull(schema.rewards.claimedAt),
                    eq(schema.rewards.questId, AUTO_CLAIM_QUEST_ID),
                ),
            );
        for (const reward of pending) {
            await claimReward(ctx.db, {
                rewardId: reward.id,
                userId: user.id,
            });
        }
    }

    const result = {
        success: sourceResults.every((entry) => !entry.error),
        recorded: recorded.recorded,
        rewardIds: recorded.rewardIds,
        progress: sourceResults.flatMap((entry) => entry.progress ?? []),
    };

    log.info("QUEST_CHECK_COMPLETE: userId={userId} result={result}", {
        userId,
        result,
    });
    return result;
}

function identityCount(user: QuestUser) {
    return (user.githubId != null ? 1 : 0) + (user.googleIds?.length ?? 0);
}

function matchesRewardKeys(user: QuestUser, ids: string[]) {
    const keys = ids.flatMap((id) => [
        rewardKey(id, user),
        ...(user.googleIds ?? []).map((googleId) =>
            rewardKey(id, { googleId }),
        ),
    ]);
    // One bound parameter even for a long list of GitHub issues.
    return sql`${schema.rewards.idempotencyKey} IN (SELECT value FROM json_each(${JSON.stringify(keys)}))`;
}

// A replacement account can see which one-time offers are unavailable,
// without inheriting the deleted account's reward history or balance.
export async function previousQuestClaims(
    ctx: QuestEvaluationContext,
    userId: string,
): Promise<Record<string, "claimed" | "unclaimed">> {
    const user = await loadQuestUser(ctx.db, userId);
    if (!user || (user.githubId == null && !user.googleId)) return {};

    // Discord uses a different identity. GitHub contributions use individual
    // issues/PRs, so this lookup never needs to fetch the GitHub board.
    const lists = await Promise.all(
        QUEST_GROUPS.filter(
            (group) =>
                group.id !== "discord-community" &&
                group.id !== "github-contributions",
        ).map((group) => group.listQuestCards(ctx)),
    );
    const ids = lists
        .flat()
        .filter((card) => card.state === "available" && !card.repeatable)
        .map((card) => card.id);
    const { rewards } = schema;
    const rows = await ctx.db
        .select({ questId: rewards.questId, claimedAt: rewards.claimedAt })
        .from(rewards)
        .where(and(isNull(rewards.userId), matchesRewardKeys(user, ids)));
    const previous: Record<string, "claimed" | "unclaimed"> = {};
    for (const row of rows) {
        if (row.questId && previous[row.questId] !== "claimed")
            previous[row.questId] = row.claimedAt ? "claimed" : "unclaimed";
    }
    return previous;
}

async function loadQuestUser(
    db: QuestEvaluationContext["db"],
    userId: string,
): Promise<QuestUser | null> {
    const [user, google] = await Promise.all([
        db
            .select({
                id: schema.user.id,
                githubId: schema.user.githubId,
                githubUsername: schema.user.githubUsername,
            })
            .from(schema.user)
            .where(eq(schema.user.id, userId))
            .get(),
        db
            .select({ accountId: schema.account.accountId })
            .from(schema.account)
            .where(
                and(
                    eq(schema.account.userId, userId),
                    eq(schema.account.providerId, "google"),
                ),
            )
            .orderBy(schema.account.createdAt, schema.account.id),
    ]);
    if (!user) return null;
    const googleIds = google.map((row) => row.accountId);
    return { ...user, googleId: googleIds[0] ?? null, googleIds };
}

async function evaluateGroup(
    ctx: QuestEvaluationContext,
    group: (typeof QUEST_GROUPS)[number],
    user: QuestUser,
): Promise<QuestEvaluationSourceResult> {
    try {
        log.info("QUEST_GROUP_START: groupId={groupId} userId={userId}", {
            groupId: group.id,
            userId: user.id,
        });
        const evaluation = await group.evaluateUser(ctx, user);
        log.info("QUEST_GROUP_PROPOSALS: groupId={groupId} count={count}", {
            groupId: group.id,
            count: evaluation.proposals.length,
        });

        return evaluation;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error(
            "QUEST_CHECK_GROUP_FAILED: groupId={groupId} error={error} stack={stack}",
            {
                groupId: group.id,
                error: message,
                stack: error instanceof Error ? error.stack : undefined,
            },
        );
        return {
            proposals: [],
            error: message,
        };
    }
}
