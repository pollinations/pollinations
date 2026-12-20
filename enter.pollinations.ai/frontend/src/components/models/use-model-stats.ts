/**
 * Hook to fetch model usage statistics from gen.pollinations.ai/models/stats:
 * an hourly Tinybird snapshot, cached server-side for an hour.
 */

import { useEffect, useMemo, useState } from "react";
import { config } from "../../config.ts";

export type ModelStats = Record<
    string,
    {
        avgCost: number;
        requestCount: number;
        userCount?: number;
        avgResponseMs?: number | null;
    }
>;

type TinybirdResponse = {
    data?: Array<{
        model: string;
        avg_cost_usd: number;
        avg_response_ms?: number | null;
        request_count?: number;
        priced_success_count?: number;
        user_count?: number;
    }>;
};

export function useModelStats(): {
    stats: ModelStats;
    isLoading: boolean;
    error: Error | null;
} {
    const [stats, setStats] = useState<ModelStats>({});
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<Error | null>(null);

    useEffect(() => {
        let cancelled = false;

        async function fetchStats() {
            try {
                const response = await fetch(
                    `${config.genBaseUrl}/models/stats`,
                );
                if (!response.ok) {
                    throw new Error(`API error: ${response.status}`);
                }

                const data: TinybirdResponse = await response.json();

                if (cancelled) return;

                const statsMap: ModelStats = {};
                for (const row of data.data || []) {
                    statsMap[row.model] = {
                        avgCost: row.avg_cost_usd,
                        avgResponseMs: row.avg_response_ms,
                        requestCount:
                            row.request_count ?? row.priced_success_count ?? 0,
                        userCount: row.user_count,
                    };
                }

                setStats(statsMap);
                setError(null);
            } catch (err) {
                if (cancelled) return;
                setError(
                    err instanceof Error ? err : new Error("Unknown error"),
                );
            } finally {
                if (!cancelled) {
                    setIsLoading(false);
                }
            }
        }

        fetchStats();

        return () => {
            cancelled = true;
        };
    }, []);

    // Memoize to prevent unnecessary re-renders when stats haven't changed
    const memoizedStats = useMemo(() => stats, [stats]);

    return { stats: memoizedStats, isLoading, error };
}
