import { useCallback, useEffect, useMemo, useState } from "react";
import type { VideoReference } from "../connect-draft";

export const REFERENCE_MEDIA_ORDER = ["image", "video", "audio"] as const;
export type ReferenceMedia = (typeof REFERENCE_MEDIA_ORDER)[number];

/** The queued references grouped by media, in queue order. */
export function groupReferenceQueue(
    queue: VideoReference[],
): Record<ReferenceMedia, File[]> {
    const grouped: Record<ReferenceMedia, File[]> = {
        image: [],
        video: [],
        audio: [],
    };
    for (const { media, file } of queue) grouped[media].push(file);
    return grouped;
}

/** New queue entries for files added under one media kind. */
export function queuedReferences(
    media: ReferenceMedia,
    files: File[],
    createId: () => string = () => crypto.randomUUID(),
): VideoReference[] {
    return files.map((file) => ({ id: createId(), media, file }));
}

/**
 * The frame pair after setting one slot. Clearing the first frame clears
 * the last frame too: a last frame without a first has nothing to pair with.
 */
export function withFrameImage(
    current: File[],
    index: number,
    files: File[],
): File[] {
    const next: Array<File | undefined> = [current[0], current[1]];
    next[index] = files[0];
    if (index === 0 && !files[0]) next[1] = undefined;
    return next.filter((file): file is File => !!file);
}

/** Clip lengths for the clips still selected; the rest are forgotten. */
export function pruneClipDurations(
    durations: Map<File, number | null>,
    clips: File[],
): Map<File, number | null> {
    return new Map([...durations].filter(([file]) => clips.includes(file)));
}

export type UseReferenceUploadsOptions = {
    /** Files restored from a saved draft, used as the initial state. */
    initialImages: File[];
    initialQueue: VideoReference[];
    initialAudioFiles: File[];
    /**
     * Which selection the clip lengths belong to: a video model's queued
     * audio references, or an audio model's own files.
     */
    clipSource: "queue-audio" | "audio-files";
};

/**
 * The reference media a visitor has attached: still images (edits, frames,
 * agent images), the mixed-media queue (video references, agent audio and
 * video), an audio model's input files, and the measured length of each
 * selected audio clip.
 */
export function useReferenceUploads({
    initialImages,
    initialQueue,
    initialAudioFiles,
    clipSource,
}: UseReferenceUploadsOptions) {
    const [referenceImages, setReferenceImages] =
        useState<File[]>(initialImages);
    const [referenceQueue, setReferenceQueue] =
        useState<VideoReference[]>(initialQueue);
    const videoReferences = useMemo(
        () => groupReferenceQueue(referenceQueue),
        [referenceQueue],
    );
    const [audioFiles, setAudioFiles] = useState<File[]>(initialAudioFiles);

    const selectedAudioClips =
        clipSource === "queue-audio" ? videoReferences.audio : audioFiles;
    const [clipDurations, setClipDurations] = useState(
        () => new Map<File, number | null>(),
    );
    useEffect(() => {
        setClipDurations((previous) =>
            pruneClipDurations(previous, selectedAudioClips),
        );
    }, [selectedAudioClips]);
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

    const appendToQueue = useCallback(
        (media: ReferenceMedia, files: File[]) => {
            const added = queuedReferences(media, files);
            setReferenceQueue((previous) => [...previous, ...added]);
        },
        [],
    );
    const removeFromQueue = useCallback((item: VideoReference) => {
        setReferenceQueue((previous) =>
            previous.filter((entry) => entry !== item),
        );
    }, []);
    const setFrameImage = useCallback((index: number, files: File[]) => {
        setReferenceImages((current) => withFrameImage(current, index, files));
    }, []);

    return {
        referenceImages,
        setReferenceImages,
        referenceQueue,
        setReferenceQueue,
        videoReferences,
        audioFiles,
        setAudioFiles,
        selectedAudioClips,
        clipDurations,
        rememberClipDuration,
        appendToQueue,
        removeFromQueue,
        setFrameImage,
    };
}
