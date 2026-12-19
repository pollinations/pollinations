import { useCallback, useEffect, useMemo, useState } from "react";
import type { VideoReference } from "./connect-draft";

export type ReferenceMedia = "image" | "video" | "audio";

export type ReferenceMediaInputs = {
    images?: File[];
    queue?: VideoReference[];
    audio?: File[];
};

/**
 * The Playground's reference inputs: still-image frames, the video/audio
 * reference queue, the audio clips of the audio tab, which recorder is
 * running, and the clip lengths the browser reported for validation.
 */
export function useReferenceMedia({
    images = [],
    queue = [],
    audio = [],
}: ReferenceMediaInputs = {}) {
    const [referenceImages, setReferenceImages] = useState<File[]>(images);
    const [referenceQueue, setReferenceQueue] =
        useState<VideoReference[]>(queue);
    const [audioFiles, setAudioFiles] = useState<File[]>(audio);
    const [recordingAudio, setRecordingAudio] = useState(false);
    const [recordingVideo, setRecordingVideo] = useState(false);

    const videoReferences = useMemo(() => {
        const grouped: Record<ReferenceMedia, File[]> = {
            image: [],
            video: [],
            audio: [],
        };
        for (const { media, file } of referenceQueue) grouped[media].push(file);
        return grouped;
    }, [referenceQueue]);

    const addReferences = useCallback(
        (files: File[], media: ReferenceMedia) => {
            const added = files.map((file) => ({
                id: crypto.randomUUID(),
                media,
                file,
            }));
            setReferenceQueue((previous) => [...previous, ...added]);
        },
        [],
    );

    const setFrameImage = useCallback((index: number, files: File[]) => {
        setReferenceImages((current) => {
            const next: Array<File | undefined> = [current[0], current[1]];
            next[index] = files[0];
            if (index === 0 && !files[0]) next[1] = undefined;
            return next.filter((file): file is File => !!file);
        });
    }, []);

    /** Restores a tab draft's inputs when the visitor switches tabs. */
    const setInputs = useCallback(
        ({
            images: nextImages = [],
            queue: nextQueue = [],
            audio: nextAudio = [],
        }: ReferenceMediaInputs) => {
            setReferenceImages(nextImages);
            setReferenceQueue(nextQueue);
            setAudioFiles(nextAudio);
        },
        [],
    );

    const [clipDurations, setClipDurations] = useState(
        () => new Map<File, number | null>(),
    );
    useEffect(() => {
        setClipDurations(
            (previous) =>
                new Map(
                    [...previous].filter(
                        ([file]) =>
                            audioFiles.includes(file) ||
                            videoReferences.audio.includes(file),
                    ),
                ),
        );
    }, [audioFiles, videoReferences]);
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

    return {
        referenceImages,
        setReferenceImages,
        referenceQueue,
        setReferenceQueue,
        audioFiles,
        setAudioFiles,
        videoReferences,
        recordingAudio,
        setRecordingAudio,
        recordingVideo,
        setRecordingVideo,
        addReferences,
        setFrameImage,
        setInputs,
        clipDurations,
        rememberClipDuration,
    };
}
