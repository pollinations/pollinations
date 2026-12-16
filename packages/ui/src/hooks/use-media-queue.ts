import { useMemo, useState } from "react";

export type QueuedMedia<M extends string> = {
    id: string;
    media: M;
    file: File;
};

/** Reference files of several kinds, kept in the order they were added. */
export function useMediaQueue<M extends string>(
    kinds: readonly M[],
    initial: QueuedMedia<M>[] = [],
) {
    const [queue, setQueue] = useState(initial);
    const byMedia = useMemo(() => {
        const grouped = Object.fromEntries(
            kinds.map((kind) => [kind, [] as File[]]),
        ) as Record<M, File[]>;
        for (const { media, file } of queue) grouped[media].push(file);
        return grouped;
    }, [kinds, queue]);

    return {
        queue,
        setQueue,
        byMedia,
        add(media: M, files: File[]) {
            const added = files.map((file) => ({
                id: crypto.randomUUID(),
                media,
                file,
            }));
            setQueue((previous) => [...previous, ...added]);
        },
        remove(item: QueuedMedia<M>) {
            setQueue((previous) => previous.filter((entry) => entry !== item));
        },
    };
}

export type UseMediaQueueResult = ReturnType<typeof useMediaQueue>;
