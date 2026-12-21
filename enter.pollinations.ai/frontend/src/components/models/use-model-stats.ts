/**
 * Hook to fetch model usage statistics from gen.pollinations.ai/models/stats:
 * an hourly Tinybird snapshot, cached server-side for an hour.
 */

import { useEffect, useState } from "react";
import { config } from "../../config.ts";

export type ModelStats = Record<
    string,
    { avgCost: number; requestCount: number; userCount?: number }
>;

type TinybirdResponse = {
    data?: Array<{
        model: string;
        avg_cost_usd: number;
        request_count?: number;
        priced_success_count?: number;
        user_count?: number;
    }>;
};

/** Empty until loaded, and when the fetch fails: stats are optional. */
export function useModelStats(): { stats: ModelStats; loading: boolean } {
    const [stats, setStats] = useState<ModelStats>({});
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let cancelled = false;

        async function fetchStats() {
            try {
                const response = await fetch(
                    `${config.genBaseUrl}/models/stats`,
                    // Lists wait for these optional stats, but not for long.
                    { signal: AbortSignal.timeout(5000) },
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
                        requestCount:
                            row.request_count ?? row.priced_success_count ?? 0,
                        userCount: row.user_count,
                    };
                }

                setStats(statsMap);
            } catch (error) {
                console.error("Model stats fetch failed:", error);
            } finally {
                if (!cancelled) setLoading(false);
            }
        }

        fetchStats();

        return () => {
            cancelled = true;
        };
    }, []);

    return { stats, loading };
}
