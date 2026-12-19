import { useCallback, useEffect, useState } from "react";

export type ClipDurations = ReadonlyMap<File, number | null>;

export type UseClipDurationsValue = {
    /** Known duration (or an explicit null) per selected clip. */
    clipDurations: ClipDurations;
    /** Record a clip's browser-readable duration; null marks it unreadable. */
    rememberClipDuration: (file: File, seconds: number | null) => void;
};

/**
 * Browser-read durations for the selected audio clips, pruned whenever the
 * selection changes so a removed clip never lingers in the map.
 */
export function useClipDurations(
    selectedClips: readonly File[],
): UseClipDurationsValue {
    const [clipDurations, setClipDurations] = useState(
        () => new Map<File, number | null>(),
    );
    useEffect(() => {
        setClipDurations(
            (previous) =>
                new Map(
                    [...previous].filter(([file]) =>
                        selectedClips.includes(file),
                    ),
                ),
        );
    }, [selectedClips]);
    const rememberClipDuration = useCallback(
        (file: File, seconds: number | null) => {
            setClipDurations((previous) =>
                previous.get(file) === seconds
                    ? previous
                    : new Map(previous).set(file, seconds),
            );
        },
        [],
    );
    return { clipDurations, rememberClipDuration };
}
