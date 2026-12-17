import type { Logger } from "@logtape/logtape";
import { cached } from "../cache.ts";

export const TINYBIRD_MODEL_STATS_URL =
    "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json?token=p.eyJ1IjogImFjYTYzZjc5LThjNTYtNDhlNC05NWJjLWEyYmFjMTY0NmJkMyIsICJpZCI6ICI5ZWZmMGM3Ni1kOTZkLTQwYjgtYWQwOC1mNDFlMmRiYjBmYTIiLCAiaG9zdCI6ICJnY3AtZXVyb3BlLXdlc3QyIn0.6VnVkAQ5h_fkcDZVDUoU38dzTxaw0xo3DnmKkhECbA8&limit=5000";
const CACHE_KEY = "model-stats-v3";
const CACHE_TTL = 3600; // 1 hour

// Raw Tinybird response format - no transformation needed
export type TinybirdModelStats = {
    data: Array<{
        model: string;
        avg_cost_usd: number;
        request_count?: number;
        priced_success_count?: number;
        user_count?: number;
    }>;
};

export async function getModelStats(
    kv: KVNamespace,
    log: Logger,
): Promise<TinybirdModelStats | null> {
    // Failures stay outside the cache, so the next request retries instead of
    // serving empty stats for an hour.
    try {
        return await cached(fetchModelStats, {
            log,
            ttl: CACHE_TTL,
            kv,
            keyGenerator: () => CACHE_KEY,
        })();
    } catch (error) {
        log.error("Failed to fetch model stats from Tinybird: {error}", {
            error,
        });
        return null;
    }
}

async function fetchModelStats(): Promise<TinybirdModelStats> {
    // Same hardening as the model-status route: a slow pipe must fail fast
    // (5s deadline) instead of pinning the Worker — the KV cache only
    // covers successes — and a redirect is refused because the pipe URL is
    // pinned.
    const response = await fetch(TINYBIRD_MODEL_STATS_URL, {
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
        throw new Error(`Tinybird API error: ${response.status}`);
    }
    return (await response.json()) as TinybirdModelStats;
}
