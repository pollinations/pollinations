export const FREE_MODEL_RPM = 20;
export const FREE_MODEL_DAILY_LIMIT = 2_000;

export const FREE_MODEL_LIMITS = `Each account gets ${FREE_MODEL_RPM} requests per minute and ${FREE_MODEL_DAILY_LIMIT.toLocaleString("en-US")} in any 24 hours across all free models.`;

export function freeModelRpm(modelLimit?: number | null): number {
    return Math.min(modelLimit ?? FREE_MODEL_RPM, FREE_MODEL_RPM);
}

export function freeModelAccess(paidOnly: boolean): string {
    const balance = paidOnly ? "paid" : "Quest or paid";
    return `No charge per request, except for safety checks you turn on with safe, which use paid balance. A positive ${balance} balance is required. ${FREE_MODEL_LIMITS}`;
}
