import { type SyntheticEvent, useEffect, useRef, useState } from "react";

export type UseMediaPlaybackOptions = {
    src: string;
    disabled?: boolean;
    /** Called with the duration in seconds, or null when it can't be read. */
    onDuration?: (seconds: number | null) => void;
    /** Elements matching this selector pause each other when one starts. */
    exclusiveSelector?: string;
};

/** Playback state for one `<audio>` or `<video>` element, plus the props that feed it. */
export function useMediaPlayback({
    src,
    disabled = false,
    onDuration,
    exclusiveSelector = ".polli-upload-tile",
}: UseMediaPlaybackOptions) {
    const mediaRef = useRef<HTMLMediaElement | null>(null);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const [error, setError] = useState(false);

    useEffect(() => {
        if (disabled) mediaRef.current?.pause();
    }, [disabled]);

    useEffect(() => {
        if (!src || !onDuration) return;
        // Some mobile browsers defer metadata until the first user gesture.
        const timer = window.setTimeout(() => {
            if (mediaRef.current && mediaRef.current.readyState < 1)
                onDuration(null);
        }, 5000);
        return () => window.clearTimeout(timer);
    }, [src, onDuration]);

    function updateDuration(event: SyntheticEvent<HTMLMediaElement>) {
        const seconds = event.currentTarget.duration;
        const known = Number.isFinite(seconds) ? seconds : null;
        setDuration(known ?? 0);
        onDuration?.(known);
    }

    const mediaProps = {
        onLoadStart: () => {
            setPlaying(false);
            setPosition(0);
            setDuration(0);
            setError(false);
        },
        onLoadedMetadata: updateDuration,
        onDurationChange: updateDuration,
        onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) =>
            setPosition(event.currentTarget.currentTime),
        onPlay: (event: SyntheticEvent<HTMLMediaElement>) => {
            setPlaying(true);
            const current = event.currentTarget;
            if (current.closest(exclusiveSelector)) {
                for (const other of current.ownerDocument.querySelectorAll<HTMLMediaElement>(
                    `${exclusiveSelector} :is(audio, video)`,
                )) {
                    if (other !== current && !other.paused) other.pause();
                }
            }
        },
        onPause: (event: SyntheticEvent<HTMLMediaElement>) => {
            setPlaying(false);
            if (!event.currentTarget.ended) event.currentTarget.currentTime = 0;
        },
        onEnded: () => setPlaying(false),
        onError: () => {
            setError(true);
            onDuration?.(null);
        },
    };

    function toggle() {
        const element = mediaRef.current;
        if (!element) return;
        if (element.paused) {
            void element.play().catch((cause: unknown) => {
                if (
                    !(
                        cause instanceof DOMException &&
                        cause.name === "AbortError"
                    )
                )
                    setError(true);
            });
        } else {
            element.pause();
        }
    }

    return { mediaRef, playing, position, duration, error, mediaProps, toggle };
}
