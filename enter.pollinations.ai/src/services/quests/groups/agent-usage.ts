import { fetchTinybirdRows, requireTinybirdReadToken } from "../../tinybird.ts";
import type { QuestDefinition } from "../definitions.ts";
import {
    type QuestEvaluation,
    type QuestEvaluationContext,
    type QuestUser,
    questToCard,
} from "../types.ts";

const useAgentQuest: QuestDefinition = {
    id: "use_agent",
    title: "Use an agent",
    description:
        "Make one successful request to any prompt, code, or externally hosted [agent](https://gen.pollinations.ai/docs/tag/community-agents).",
    category: "setup",
    scope: "perUser",
    rewardAmount: 0.25,
    balanceBucket: "tier",
};

const createUsedAgentQuest: QuestDefinition = {
    id: "create_used_agent",
    title: "Create an agent that gets used",
    description:
        "Create an [agent](https://enter.pollinations.ai/my-models) that receives at least one successful request. Your own test request counts.",
    category: "grow",
    scope: "perUser",
    rewardAmount: 2,
    balanceBucket: "tier",
    // Retained only so existing rewards remain visible and claimable.
    state: "completed",
};

const useCommunityModelQuest: QuestDefinition = {
    id: "use_community_model",
    title: "Try a community model",
    description:
        "Make one successful request to a [community model](https://gen.pollinations.ai/docs/tag/community-models) that isn't free. Free community models don't count. Agents have their own quest.",
    category: "setup",
    scope: "perUser",
    rewardAmount: 0.25,
    balanceBucket: "tier",
    // Retained only so existing rewards remain visible and claimable.
    state: "completed",
};

const createUsedCommunityModelQuest: QuestDefinition = {
    id: "create_used_community_model",
    title: "Your community model gets used",
    description:
        "Publish a [community model](https://enter.pollinations.ai/my-models?tab=models). Earn this after other people spend more than $0.50 from their paid balance in total on your community models. Your own requests and agents do not count.",
    category: "grow",
    scope: "perUser",
    rewardAmount: 2,
    balanceBucket: "tier",
};

export const QUESTS = [
    useAgentQuest,
    createUsedAgentQuest,
    useCommunityModelQuest,
    createUsedCommunityModelQuest,
];

/** BYOM: rewards for a published model or agent getting used. */
export const BYOM_QUEST_IDS = [
    createUsedAgentQuest.id,
    createUsedCommunityModelQuest.id,
];

// Each live quest completes when its flag from quest_agent_usage is 1.
const QUEST_FLAGS = [
    ["usedAgent", useAgentQuest],
    ["createdUsedCommunityModel", createUsedCommunityModelQuest],
] as const;

type QuestFlag = (typeof QUEST_FLAGS)[number][0];

export async function listQuestCards() {
    return QUESTS.map(questToCard);
}

export async function evaluateUser(
    { env }: QuestEvaluationContext,
    user: QuestUser,
): Promise<QuestEvaluation> {
    const rows = await fetchTinybirdRows<
        { userId: string } & Record<QuestFlag, number>
    >(
        new URL(env.TINYBIRD_INGEST_URL).origin,
        "/v0/pipes/quest_agent_usage.json",
        requireTinybirdReadToken(env),
        { user_id: user.id, github_username: user.githubUsername ?? "" },
    );
    const row = rows.find((entry) => entry.userId === user.id);
    return {
        proposals: QUEST_FLAGS.filter(([flag]) => row?.[flag] === 1).map(
            ([, quest]) => ({ quest, userId: user.id }),
        ),
    };
}
