export const FREE_MODEL_RPM = 10;
export const FREE_MODEL_DAILY_LIMIT = 2_000;

export const FREE_MODEL_LIMITS = `Each account gets ${FREE_MODEL_RPM} requests per minute and ${FREE_MODEL_DAILY_LIMIT.toLocaleString("en-US")} in any 24 hours across all free models.`;

export function freeModelAccess(paidOnly: boolean): string {
    const balance = paidOnly ? "paid" : "Quest or paid";
    return `No charge per request. A positive ${balance} balance is required. ${FREE_MODEL_LIMITS}`;
}
