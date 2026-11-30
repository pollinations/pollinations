type LocalLimitBindings = {
    ENVIRONMENT: string;
    LOCAL_TEXT_CONCURRENCY_QUEST?: string;
    LOCAL_TEXT_CONCURRENCY_TOTAL?: string;
    LOCAL_QUEST_DAILY_POLLEN?: string;
    LOCAL_PAID_POLLEN_HOLDS?: string;
};

export const PAID_REQUEST_HOLD = 0.5;

export function localPaidHoldsEnabled(env: LocalLimitBindings): boolean {
    return (
        (env.ENVIRONMENT === "development" || env.ENVIRONMENT === "test") &&
        env.LOCAL_PAID_POLLEN_HOLDS === "true"
    );
}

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
