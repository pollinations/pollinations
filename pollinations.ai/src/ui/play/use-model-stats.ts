import { useEffect, useState } from "react";
import { type ModelRunStat, modelRunStats } from "./run-stats";

/** Typical cost and time per model. Undefined while loading, empty on failure. */
export function useModelStats(baseUrl: string): ModelRunStat[] | undefined {
    const [stats, setStats] = useState<ModelRunStat[]>();
    useEffect(() => {
        fetch(`${baseUrl}/models/stats`, {
            signal: AbortSignal.timeout(5000),
        })
            .then((response) => response.json())
            .then(({ data }) => setStats(modelRunStats(data)))
            .catch(() => setStats([]));
    }, [baseUrl]);
    return stats;
}
