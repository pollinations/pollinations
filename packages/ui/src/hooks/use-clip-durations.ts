import { useCallback, useEffect, useState } from "react";

/**
 * The durations the players have reported for the selected clips. Pass a
 * stable array: clips that leave it are forgotten.
 */
export function useClipDurations(files: File[]) {
    const [durations, setDurations] = useState(
        () => new Map<File, number | null>(),
    );
    useEffect(() => {
        setDurations(
            (previous) =>
                new Map([...previous].filter(([file]) => files.includes(file))),
        );
    }, [files]);
    const remember = useCallback((file: File, seconds: number | null) => {
        setDurations((previous) =>
            previous.get(file) === seconds
                ? previous
                : new Map(previous).set(file, seconds),
        );
    }, []);
    return { durations, remember };
}

export type UseClipDurationsResult = ReturnType<typeof useClipDurations>;
