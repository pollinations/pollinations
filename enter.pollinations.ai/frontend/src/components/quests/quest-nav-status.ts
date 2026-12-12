export const QUEST_STATUS_UPDATED_EVENT = "pollinations:quest-status-updated";

type Quest = { id: string; state: string; category?: string };
type Reward = {
    questId: string | null;
    claimedAt: string | null;
    pollenAmount: number;
};

export function questNavLabel(
    quests: readonly Quest[],
    rewards: readonly Reward[],
): string | null {
    const claimable = rewards.filter(
        (reward) => reward.claimedAt == null,
    ).length;
    if (claimable > 0) return `${claimable} claimable`;

    const completed = new Set(
        rewards
            .map((reward) => reward.questId)
            .filter((id): id is string => id != null),
    );
    const available = quests.filter(
        (quest) => quest.state === "available" && !completed.has(quest.id),
    ).length;
    return available > 0 ? `${available} new!` : null;
}

/** What the rewards ready to claim add up to, paid and Quest together.
 *  Rounded, so float drift can't show $9.99 for $10 (formatUsd truncates). */
export function questClaimableAmount(rewards: readonly Reward[]): number {
    const sum = rewards.reduce(
        (total, reward) =>
            reward.claimedAt == null ? total + reward.pollenAmount : total,
        0,
    );
    return Math.round(sum * 10_000) / 10_000;
}
