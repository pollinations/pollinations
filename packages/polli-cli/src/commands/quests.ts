import chalk from "chalk";
import { Command } from "commander";
import { gen, requireKey } from "../lib/api.js";
import { ENTER_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printTable,
    printWarn,
} from "../lib/output.js";

type QuestStatus = "open" | "claimable" | "claimed" | "closed" | "coming";

interface QuestReward {
    id: string;
    questId: string | null;
    title: string;
    pollenAmount: number;
    balanceBucket: string;
    earnedAt: string;
    claimedAt: string | null;
}

interface QuestEntry {
    id: string;
    title: string;
    description: string;
    category: string;
    state: "available" | "completed" | "coming_soon";
    status?: "open" | "completed" | "coming_soon";
    rewardAmount: number;
    balanceBucket: string;
    url: string | null;
    reward?: QuestReward | null;
}

interface DisplayQuest extends QuestEntry {
    claimableRewards: QuestReward[];
}

interface QuestsResponse {
    quests: QuestEntry[];
}

// Unclaimed rewards in the history take priority over the latest catalog
// reward. Without history, fall back to that reward and the quest's own state.
function questStatus(quest: DisplayQuest): QuestStatus {
    if (quest.state === "coming_soon" || quest.status === "coming_soon") {
        return "coming";
    }
    if (quest.claimableRewards.length > 0) return "claimable";
    if (quest.reward)
        return quest.reward.claimedAt === null ? "claimable" : "claimed";
    if (quest.state === "completed" || quest.status === "completed") {
        // Completed without a reward for this account: closed by someone else.
        return "closed";
    }
    return "open";
}

function colorStatus(status: QuestStatus): string {
    switch (status) {
        case "claimable":
            return chalk.green(status);
        case "claimed":
            return chalk.cyan(status);
        case "closed":
        case "coming":
            return chalk.dim(status);
        default:
            return status;
    }
}

// The icon says which balance a reward lands in; the amount is dollars.
const bucketIcon = (bucket: string) => (bucket === "pack" ? "💳" : "🌱");

function rewardLabel(quest: DisplayQuest): string {
    if (quest.claimableRewards.length > 0) {
        const labels = new Map<string, number>();
        for (const reward of quest.claimableRewards) {
            const label = `${bucketIcon(reward.balanceBucket)} $${reward.pollenAmount}`;
            labels.set(label, (labels.get(label) ?? 0) + 1);
        }
        return Array.from(labels, ([label, count]) =>
            count === 1 ? label : `${label} ×${count}`,
        ).join(", ");
    }
    const bucket = quest.reward?.balanceBucket ?? quest.balanceBucket;
    const amount = quest.reward?.pollenAmount ?? quest.rewardAmount;
    return `${bucketIcon(bucket)} $${amount}`;
}

function filterQuests(
    quests: DisplayQuest[],
    opts: Record<string, unknown>,
): DisplayQuest[] {
    const wanted = new Set<QuestStatus>();
    if (opts.open) wanted.add("open");
    if (opts.claimable) wanted.add("claimable");
    if (opts.claimed) wanted.add("claimed");
    if (opts.closed) wanted.add("closed");
    if (opts.comingSoon) wanted.add("coming");
    if (wanted.size === 0) return quests;
    return quests.filter((quest) => wanted.has(questStatus(quest)));
}

function renderQuests(quests: DisplayQuest[]): void {
    if (getOutputMode() === "json") {
        printResult(
            quests.map((quest) => ({
                ...quest,
                status: questStatus(quest),
            })),
        );
        return;
    }

    printTable(
        quests.map((quest) => ({
            status: colorStatus(questStatus(quest)),
            category: quest.category,
            reward: rewardLabel(quest),
            title: quest.title,
            url: quest.url ?? "-",
        })),
        ["status", "category", "reward", "title", "url"],
    );
}

export const questsCommand = new Command("quests")
    .description(
        "List your quests with claim state (open / claimable / claimed / closed / coming)",
    )
    .option("--open", "Show only open quests")
    .option("--claimable", "Show only quests with a reward ready to claim")
    .option("--claimed", "Show only already-claimed quests")
    .option("--closed", "Show only quests completed by someone else")
    .option("--coming-soon", "Show only coming-soon quests")
    .action(async (opts) => {
        try {
            const apiKey = requireKey();
            const [data, rewardHistory] = await Promise.all([
                gen<QuestsResponse>("/account/quests", { apiKey }),
                gen<{ rewards: QuestReward[] }>("/account/quests/rewards", {
                    apiKey,
                }).catch(() => null),
            ]);
            const quests = data.quests ?? [];
            const latestRewards = quests.flatMap(({ reward }) =>
                reward ? [reward] : [],
            );
            if (!Array.isArray(rewardHistory?.rewards)) {
                printWarn(
                    "Quest reward history unavailable; showing latest catalog rewards only.",
                );
            }
            const claimable = (
                Array.isArray(rewardHistory?.rewards)
                    ? rewardHistory.rewards
                    : latestRewards
            ).filter((reward) => reward.claimedAt === null);
            const pendingByQuest = new Map<string, QuestReward[]>();
            for (const reward of claimable) {
                if (!reward.questId) continue;
                const pending = pendingByQuest.get(reward.questId);
                if (pending) pending.push(reward);
                else pendingByQuest.set(reward.questId, [reward]);
            }
            const all = quests.map((quest) => ({
                ...quest,
                claimableRewards: pendingByQuest.get(quest.id) ?? [],
            }));

            if (getOutputMode() !== "json" && claimable.length > 0) {
                const total = claimable.reduce(
                    (sum, reward) => sum + reward.pollenAmount,
                    0,
                );
                const buckets = new Set(
                    claimable.map((reward) => reward.balanceBucket),
                );
                const bucket = [...buckets][0];
                const icon = buckets.size === 1 ? `${bucketIcon(bucket)} ` : "";
                printInfo(
                    `${claimable.length} reward(s) ready to claim (${icon}$${Number(total.toFixed(4))}) — claim them at ${ENTER_URL}/quests`,
                );
            }

            renderQuests(filterQuests(all, opts));
        } catch (err) {
            fail("Failed to fetch quests", err);
        }
    });
