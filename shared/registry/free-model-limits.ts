export const FREE_MODEL_RPM = 10;
export const FREE_MODEL_DAILY_LIMIT = 2_000;

export const FREE_MODEL_LIMITS = `Each account gets ${FREE_MODEL_RPM} requests per minute and ${FREE_MODEL_DAILY_LIMIT.toLocaleString("en-US")} in any 24 hours across all free models.`;

export function freeModelAccess(paidOnly: boolean): string {
    return paidOnly
        ? "No charge per request. A positive paid balance is required."
        : `No charge per request. A positive Quest or paid balance is required. ${FREE_MODEL_LIMITS}`;
}
