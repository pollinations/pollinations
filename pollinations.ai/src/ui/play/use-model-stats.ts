import { useEffect, useState } from "react";
import type { ModelRunStat } from "./run-stats";

/**
 * Per-model run statistics for the picker's price ordering: the endpoint's
 * list, `[]` when it fails, and undefined until the first answer.
 */
export function useModelStats(
    baseUrl: string,
    { timeoutMs = 5000 }: { timeoutMs?: number } = {},
): ModelRunStat[] | undefined {
    const [stats, setStats] = useState<ModelRunStat[]>();

    useEffect(() => {
        fetch(`${baseUrl}/models/stats`, {
            signal: AbortSignal.timeout(timeoutMs),
        })
            .then((response) => response.json())
            .then(({ data }) => setStats(data ?? []))
            .catch(() => setStats([]));
    }, [baseUrl, timeoutMs]);

    return stats;
}
