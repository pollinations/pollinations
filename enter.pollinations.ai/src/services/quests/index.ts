import { type QuestDefinition, questState } from "./definitions.ts";
import * as accountSetup from "./groups/account-setup.ts";
import * as agentUsage from "./groups/agent-usage.ts";
import * as appGrowth from "./groups/app-growth.ts";
import * as discordCommunity from "./groups/discord-community.ts";
import * as githubContributions from "./groups/github-contributions.ts";
import * as githubProfile from "./groups/github-profile.ts";
import * as modelUsage from "./groups/model-usage.ts";
import * as referrals from "./groups/referrals.ts";
import type { QuestCard, QuestEvaluationContext, QuestGroup } from "./types.ts";

// Only these quests can be earned through either sign-in provider.
const crossProviderQuests: QuestDefinition[] = [
    ...accountSetup.QUESTS,
    ...agentUsage.QUESTS,
    ...modelUsage.QUESTS,
    appGrowth.paidAppUsageQuest,
];
export const CROSS_PROVIDER_QUEST_IDS = new Set(
    crossProviderQuests
        .filter(
            (q) =>
                q.scope === "perUser" &&
                !q.repeatable &&
                questState(q) === "available",
        )
        .map((q) => q.id),
);

export const ACCOUNT_SETUP_QUEST_GROUP: QuestGroup = {
    id: "account-setup",
    ...accountSetup,
};

export const QUEST_GROUPS: QuestGroup[] = [
    ACCOUNT_SETUP_QUEST_GROUP,
    { id: "agent-usage", ...agentUsage },
    { id: "app-growth", ...appGrowth },
    { id: "discord-community", ...discordCommunity },
    { id: "model-usage", ...modelUsage },
    { id: "github-profile", ...githubProfile },
    { id: "github-contributions", ...githubContributions },
    { id: "referrals", ...referrals },
];

export async function listQuestCards(
    ctx: QuestEvaluationContext,
): Promise<QuestCard[]> {
    const lists = await Promise.all(
        QUEST_GROUPS.map((group) => group.listQuestCards(ctx)),
    );
    return lists.flat();
}

export type { QuestCard };
