import { useEffect, useState } from "react";

/** Whole seconds since `startedAt`, a `performance.now()` timestamp. */
export function useElapsedSeconds(startedAt: number): number {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        const timer = window.setInterval(
            () =>
                setSeconds(Math.floor((performance.now() - startedAt) / 1000)),
            100,
        );
        return () => window.clearInterval(timer);
    }, [startedAt]);
    return seconds;
}
