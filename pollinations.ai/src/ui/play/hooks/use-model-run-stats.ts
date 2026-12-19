import { useEffect, useState } from "react";
import type { ModelRunStat } from "../run-stats";

/**
 * Loads the public per-model run statistics once. Failures degrade to an
 * empty list: the picker simply shows no cost or time hints.
 */
export function useModelRunStats(
    apiBaseUrl: string,
): ModelRunStat[] | undefined {
    const [stats, setStats] = useState<ModelRunStat[]>();
    useEffect(() => {
        fetch(`${apiBaseUrl}/models/stats`, {
            signal: AbortSignal.timeout(5000),
        })
            .then((response) => response.json())
            .then(({ data }) => setStats(data ?? []))
            .catch(() => setStats([]));
    }, [apiBaseUrl]);
    return stats;
}
