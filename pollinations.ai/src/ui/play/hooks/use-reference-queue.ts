import { useMemo, useState } from "react";
import type { VideoReference } from "../connect-draft";

export type UploadMediaGroup<Media extends string> = Record<Media, File[]>;

export type UseReferenceQueueOptions<Media extends string> = {
    /** Grouping order for the derived `videoReferences`. */
    media: readonly Media[];
    initialImages?: File[];
    initialQueue?: VideoReference[];
};

export type UseReferenceQueueValue<Media extends string> = {
    /** Still-image references, also the frame pair for start/end-frame video. */
    referenceImages: File[];
    setReferenceImages: React.Dispatch<React.SetStateAction<File[]>>;
    /** Every queued reference clip, in insertion order. */
    referenceQueue: VideoReference[];
    setReferenceQueue: React.Dispatch<React.SetStateAction<VideoReference[]>>;
    /** The queue grouped by media kind. */
    videoReferences: UploadMediaGroup<Media>;
    /** Replace frame `index` with the given file (or clear it). */
    setFrameImage: (index: number, files: File[]) => void;
};

/**
 * The reference-upload queues: still images (or the first/last frame pair)
 * plus the ordered clip queue with its grouped view. File contents stay
 * local; uploads happen at generation time.
 */
export function useReferenceQueue<Media extends string>({
    media,
    initialImages = [],
    initialQueue = [],
}: UseReferenceQueueOptions<Media>): UseReferenceQueueValue<Media> {
    const [referenceImages, setReferenceImages] =
        useState<File[]>(initialImages);
    const [referenceQueue, setReferenceQueue] =
        useState<VideoReference[]>(initialQueue);
    const videoReferences = useMemo(() => {
        const grouped = Object.fromEntries(
            media.map((kind) => [kind, [] as File[]]),
        ) as UploadMediaGroup<Media>;
        for (const { media: kind, file } of referenceQueue)
            grouped[kind as Media].push(file);
        return grouped;
    }, [referenceQueue, media]);

    function setFrameImage(index: number, files: File[]) {
        setReferenceImages((current) => {
            const next: Array<File | undefined> = [current[0], current[1]];
            next[index] = files[0];
            if (index === 0 && !files[0]) next[1] = undefined;
            return next.filter((file): file is File => !!file);
        });
    }

    return {
        referenceImages,
        setReferenceImages,
        referenceQueue,
        setReferenceQueue,
        videoReferences,
        setFrameImage,
    };
}
