import { createHmac } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import {
    claimReward,
    recordRewards,
    rewardKey,
} from "@shared/billing/rewards.ts";
import * as schema from "@shared/db/better-auth.ts";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { CROSS_PROVIDER_QUEST_IDS, QUEST_GROUPS } from "./quests/index.ts";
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

    const ctx: QuestEvaluationContext = { db, env };
    const sourceResults = await Promise.all(
        groups.map((group) => evaluateGroup(ctx, group, user)),
    );
    const candidates = sourceResults.flatMap((entry) => entry.proposals);
    const keys = candidates.flatMap(({ quest }) =>
        providerKeys(quest.id, user),
    );
    const markers = keys.map((key) => linkedKey(env, key));
    const { rewards } = schema;
    const owned = eq(rewards.userId, user.id);
    const rows = await db
        .select({ questId: rewards.questId })
        .from(rewards)
        .where(
            keys.length
                ? or(
                      owned,
                      inArray(rewards.idempotencyKey, keys),
                      inArray(rewards.linkedIdentityKey, markers),
                  )
                : owned,
        );
    const earned = new Set(rows.map((row) => row.questId));
    const proposals = candidates.filter(
        (proposal) =>
            proposal.idempotencyKey ||
            proposal.quest.scope === "once" ||
            !earned.has(proposal.quest.id),
    );
    const rewardInputs = proposals.map((proposal) => {
        const reward = toReward(proposal, user);
        reward.linkedIdentityKey = otherMarker(env, user, reward);
        return reward;
    });

    const recorded = await recordRewards(db, rewardInputs);
    if (proposals.some(({ quest }) => quest.id === AUTO_CLAIM_QUEST_ID)) {
        const pending = await db
            .select({ id: rewards.id })
            .from(rewards)
            .where(
                and(
                    owned,
                    isNull(rewards.claimedAt),
                    eq(rewards.questId, AUTO_CLAIM_QUEST_ID),
                ),
            );
        for (const reward of pending) {
            await claimReward(db, {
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

type Identity = Pick<QuestUser, "githubId" | "googleId">;

function providerKeys(id: string | null, { githubId, googleId }: Identity) {
    if (!id || !CROSS_PROVIDER_QUEST_IDS.has(id)) return [];
    const keys = [];
    if (githubId != null) keys.push(rewardKey(id, { githubId }));
    if (googleId) keys.push(rewardKey(id, { googleId }));
    return keys;
}

// Only protect a reward whose original key matches one of these two identities.
function otherMarker(
    env: CloudflareBindings,
    user: Identity,
    reward: { questId?: string | null; idempotencyKey: string },
) {
    if (user.githubId == null || !user.googleId) return;
    const keys = providerKeys(reward.questId ?? null, user);
    if (!keys.includes(reward.idempotencyKey)) return;
    const other = keys.find((key) => key !== reward.idempotencyKey);
    return other && linkedKey(env, other);
}

function linkedKey(env: CloudflareBindings, key: string) {
    return createHmac("sha256", env.BETTER_AUTH_SECRET)
        .update("pollinations-quest:v1\0")
        .update(key)
        .digest("base64url");
}

// Cover older rewards and providers linked after earning, before the link disappears.
export async function protectLinkedRewards(
    env: CloudflareBindings,
    { userId, accountId: googleId }: { userId: string; accountId: string },
) {
    const db = drizzle(env.DB);
    const { rewards, user } = schema;
    const missing = isNull(rewards.linkedIdentityKey);
    const rows = await db
        .select({
            id: rewards.id,
            questId: rewards.questId,
            idempotencyKey: rewards.idempotencyKey,
            githubId: user.githubId,
        })
        .from(rewards)
        .innerJoin(user, eq(user.id, rewards.userId))
        .where(and(eq(rewards.userId, userId), missing));
    const updates = [];
    for (const { githubId, ...reward } of rows) {
        const marker = otherMarker(env, { githubId, googleId }, reward);
        if (!marker) continue;
        updates.push(
            db
                .update(rewards)
                .set({ linkedIdentityKey: marker })
                .where(and(eq(rewards.id, reward.id), missing)),
        );
    }
    const [first, ...rest] = updates;
    if (first) await db.batch([first, ...rest]);
}

async function loadQuestUser(
    db: ReturnType<typeof drizzle<typeof schema>>,
    userId: string,
): Promise<QuestUser | null> {
    const rows = await db
        .select({
            id: schema.user.id,
            githubId: schema.user.githubId,
            githubUsername: schema.user.githubUsername,
            googleId: schema.account.accountId,
        })
        .from(schema.user)
        .leftJoin(
            schema.account,
            and(
                eq(schema.account.userId, schema.user.id),
                eq(schema.account.providerId, "google"),
            ),
        )
        .where(eq(schema.user.id, userId))
        .limit(1);

    return rows[0] ?? null;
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
