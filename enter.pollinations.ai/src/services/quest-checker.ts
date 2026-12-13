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
    const identities = await questIdentities(
        ctx,
        user,
        new Set(candidates.map(({ quest }) => quest.id)),
    );
    const keys = [...identities.keys()];
    const markers = keys.map((key) => linkedKey(env, key));
    const { rewards } = schema;
    const rows = await db
        .select({ questId: rewards.questId })
        .from(rewards)
        .where(
            or(
                eq(rewards.userId, user.id),
                keys.length ? inArray(rewards.idempotencyKey, keys) : undefined,
                markers.length
                    ? inArray(rewards.linkedIdentityKey, markers)
                    : undefined,
            ),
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
        const other = identities.get(reward.idempotencyKey);
        if (other) reward.linkedIdentityKey = linkedKey(env, other);
        return reward;
    });
    log.info(
        "QUEST_CHECK_PROPOSALS: userId={userId} count={count} proposals={proposals}",
        {
            userId: user.id,
            count: rewardInputs.length,
            proposals: rewardInputs.map((r) => ({
                questId: r.questId,
                amount: r.amount,
                bucket: r.bucket,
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

// Each eligible provider key points to the other verified key, if any.
// Only enumerate static, cross-provider quests. No provider calls on deletion.
async function questIdentities(
    ctx: QuestEvaluationContext,
    user: QuestUser,
    questIds: Set<string>,
) {
    const keys = new Map<string, string | undefined>();
    if (!questIds.size) return keys;
    const groups = QUEST_GROUPS.filter((group) =>
        ["account-setup", "agent-usage", "app-growth", "model-usage"].includes(
            group.id,
        ),
    );
    const cards = await Promise.all(
        groups.map((group) => group.listQuestCards(ctx)),
    );
    for (const { id, state, repeatable } of cards.flat()) {
        if (
            !questIds.has(id) ||
            state !== "available" ||
            repeatable ||
            id === "app_listed"
        )
            continue;
        const github = user.githubId != null ? rewardKey(id, user) : undefined;
        const google = user.googleId
            ? rewardKey(id, { googleId: user.googleId })
            : undefined;
        if (github) keys.set(github, google);
        if (google) keys.set(google, github);
    }
    return keys;
}

function linkedKey(env: CloudflareBindings, key: string) {
    return createHmac("sha256", env.BETTER_AUTH_SECRET)
        .update("pollinations-quest:v1\0")
        .update(key)
        .digest("base64url");
}

// A provider may have been connected after earning, or before this protection
// existed. Save only the missing marker while the link can still be verified.
export async function protectLinkedRewards(
    env: CloudflareBindings,
    userId: string,
) {
    const db = drizzle(env.DB, { schema });
    const user = await loadQuestUser(db, userId);
    if (user?.githubId == null || !user.googleId) return;
    const { rewards } = schema;
    const rows = await db
        .select({
            id: rewards.id,
            questId: rewards.questId,
            key: rewards.idempotencyKey,
        })
        .from(rewards)
        .where(
            and(eq(rewards.userId, userId), isNull(rewards.linkedIdentityKey)),
        );
    const questIds = new Set(
        rows.flatMap(({ questId }) => (questId ? [questId] : [])),
    );
    const identities = await questIdentities({ db, env }, user, questIds);
    const updates = [];
    for (const { id, key } of rows) {
        const other = identities.get(key);
        if (!other) continue;
        updates.push(
            db
                .update(rewards)
                .set({ linkedIdentityKey: linkedKey(env, other) })
                .where(
                    and(eq(rewards.id, id), isNull(rewards.linkedIdentityKey)),
                ),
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
