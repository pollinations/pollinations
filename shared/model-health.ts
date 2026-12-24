// Shared rollup shape for catalog reliability and time-window diagnostics.
// Rollup rows count what callers experienced after fallbacks, not attempts.
export type ModelHealthRow = {
    model?: string;
    event_type?: string;
    is_rollup?: number | boolean;
    status_2xx?: number;
    errors_5xx?: number;
};

export type ModelHealthStatus = "healthy" | "degraded" | "down" | "unknown";

export type ModelHealth = {
    status: ModelHealthStatus;
    requests: number;
    /** Percentage of 2xx among 2xx + 5xx, or null without requests. */
    successRate: number | null;
};

// Diagnostic colors are independent of the >80% community discovery cutoff.
const DEGRADED_5XX_PERCENT = 5;
const DOWN_5XX_PERCENT = 20;
// Below this a status is noise, so it stays "unknown" ("No data"). At 10, one
// failure can never read as down. Same cutoff as the Model Monitor's "Low
// sample" chip.
const MIN_STATUS_REQUESTS = 10;

export const MIN_RELIABILITY_REQUESTS = 5;
export const LISTING_PERCENT = 80;
// A hidden model returns only above this, so the about ±6-point noise of a
// 50-request sample near 80% does not flip it in and out of listings.
export const RELIST_PERCENT = 85;

/**
 * Discovery is fail-open without recent observations or with fewer than
 * MIN_RELIABILITY_REQUESTS of them. A rate with zero requests is the marker
 * for an agent whose base model is gone, which stays hidden. A model that
 * was hidden needs more than RELIST_PERCENT to be listed again.
 */
export function isModelReliable(
    successRate: number | null | undefined,
    requests?: number | null,
    wasHidden = false,
): boolean {
    if (successRate == null) return true;
    if (requests && requests < MIN_RELIABILITY_REQUESTS) return true;
    return successRate > (wasHidden ? RELIST_PERCENT : LISTING_PERCENT);
}

/** Health per model id and category (`text`, `image`, ...) from rollup rows. */
export function modelHealthLookup(
    rows: ModelHealthRow[],
): (model: string, category: string) => ModelHealth {
    const rollups = new Map(
        rows
            .filter((row) => row.is_rollup)
            .map((row) => [`${row.model}\0${row.event_type}`, row]),
    );
    return (model, category) =>
        modelHealthFromRow(rollups.get(`${model}\0generate.${category}`));
}

export function modelHealthFromRow(
    row: ModelHealthRow | undefined,
): ModelHealth {
    const success = row?.status_2xx ?? 0;
    const errors5xx = row?.errors_5xx ?? 0;
    const requests = success + errors5xx;
    if (requests === 0) {
        return { status: "unknown", requests: 0, successRate: null };
    }
    const percent5xx = (errors5xx / requests) * 100;
    const status =
        requests < MIN_STATUS_REQUESTS
            ? "unknown"
            : percent5xx >= DOWN_5XX_PERCENT
              ? "down"
              : percent5xx >= DEGRADED_5XX_PERCENT
                ? "degraded"
                : "healthy";
    return { status, requests, successRate: (success / requests) * 100 };
}
