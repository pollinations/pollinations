import type { Logger } from "@logtape/logtape";
import { cached } from "../cache.ts";

export function fetchStatsPipe(
    token: string,
    pipe: string,
    { params, ...init }: RequestInit & { params?: URLSearchParams } = {},
) {
    if (!token) throw new Error("Missing Tinybird stats token");
    const url = new URL(
        `https://api.europe-west2.gcp.tinybird.co/v0/pipes/${pipe}.json`,
    );
    if (params) url.search = params.toString();
    return fetch(url, {
        ...init,
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
    });
}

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
    env: { KV: KVNamespace; TINYBIRD_GEN_STATS_READ_TOKEN: string },
    log: Logger,
): Promise<TinybirdModelStats | null> {
    // Failures stay outside the cache, so the next request retries instead of
    // serving empty stats for an hour.
    try {
        return await cached(
            () => fetchModelStats(env.TINYBIRD_GEN_STATS_READ_TOKEN),
            {
                log,
                ttl: CACHE_TTL,
                kv: env.KV,
                keyGenerator: () => CACHE_KEY,
            },
        )();
    } catch (error) {
        log.error("Failed to fetch model stats from Tinybird: {error}", {
            error,
        });
        return null;
    }
}

async function fetchModelStats(token: string): Promise<TinybirdModelStats> {
    const response = await fetchStatsPipe(token, "public_model_stats", {
        // Balance estimates need models beyond the pipe's default top 50.
        params: new URLSearchParams({ limit: "5000" }),
    });
    if (!response.ok) {
        throw new Error(`Tinybird API error: ${response.status}`);
    }
    return (await response.json()) as TinybirdModelStats;
}
