type LocalLimitBindings = {
    ENVIRONMENT: string;
    LOCAL_TEXT_CONCURRENCY_QUEST?: string;
    LOCAL_TEXT_CONCURRENCY_TOTAL?: string;
    LOCAL_QUEST_DAILY_POLLEN?: string;
};

function positiveCount(value: string | undefined): number {
    const limit = Number(value);
    return Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
}

export function localTextLimits(env: LocalLimitBindings) {
    const local =
        env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test";
    const daily = Number(env.LOCAL_QUEST_DAILY_POLLEN);
    return {
        questConcurrency: local
            ? positiveCount(env.LOCAL_TEXT_CONCURRENCY_QUEST)
            : 0,
        totalConcurrency: local
            ? positiveCount(env.LOCAL_TEXT_CONCURRENCY_TOTAL)
            : 0,
        dailyQuestPollen:
            local && Number.isFinite(daily) && daily > 0 ? daily : 0,
    };
}
