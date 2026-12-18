import {
    type RefObject,
    type SyntheticEvent,
    useEffect,
    useRef,
    useState,
} from "react";

export type MediaPlaybackOptions = {
    src: string;
    disabled?: boolean;
    /** Report the clip length (null when the browser cannot load metadata). */
    onDuration?: (seconds: number | null) => void;
    /** Runs after the element starts playing, e.g. to pause sibling players. */
    onPlay?: (element: HTMLMediaElement) => void;
    /** Rewind to the start on pause rather than resume where it stopped. */
    resetOnPause?: boolean;
    /** Error the preview when playback itself fails; Video player ignores it. */
    reportPlayError?: boolean;
    /** Milliseconds to wait for metadata before reporting an unknown duration. */
    metadataTimeoutMs?: number;
};

export type MediaPlayback = {
    mediaRef: RefObject<HTMLMediaElement | null>;
    playing: boolean;
    position: number;
    duration: number;
    error: boolean;
    /** Play/pause, or flag the preview when play() fails. */
    toggle: () => void;
    seek: (seconds: number) => void;
    /** Element props that keep the state above in sync. */
    handlers: {
        onLoadStart: () => void;
        onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => void;
        onDurationChange: (event: SyntheticEvent<HTMLMediaElement>) => void;
        onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) => void;
        onPlay: (event: SyntheticEvent<HTMLMediaElement>) => void;
        onPause: (event: SyntheticEvent<HTMLMediaElement>) => void;
        onEnded: () => void;
        onError: () => void;
    };
};

/**
 * Playback state for one <audio> or <video>: play/pause, position, duration and
 * load errors, with the element handlers that keep them current.
 */
export function useMediaPlayback({
    src,
    disabled = false,
    onDuration,
    onPlay,
    resetOnPause = false,
    reportPlayError = false,
    metadataTimeoutMs = 5000,
}: MediaPlaybackOptions): MediaPlayback {
    const mediaRef = useRef<HTMLMediaElement | null>(null);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const [error, setError] = useState(false);

    useEffect(() => {
        if (disabled) mediaRef.current?.pause();
    }, [disabled]);

    useEffect(() => {
        if (!src || !onDuration || metadataTimeoutMs === null) return;
        // Some mobile browsers defer metadata until the first user gesture.
        const timer = setTimeout(() => {
            if (mediaRef.current && mediaRef.current.readyState < 1)
                onDuration(null);
        }, metadataTimeoutMs);
        return () => clearTimeout(timer);
    }, [src, onDuration, metadataTimeoutMs]);

    function readDuration(event: SyntheticEvent<HTMLMediaElement>) {
        const seconds = event.currentTarget.duration;
        const known = Number.isFinite(seconds) ? seconds : null;
        setDuration(known ?? 0);
        onDuration?.(known);
    }

    function toggle() {
        const element = mediaRef.current;
        if (!element) return;
        if (element.paused) {
            void element.play().catch((cause: unknown) => {
                const aborted =
                    cause instanceof DOMException &&
                    cause.name === "AbortError";
                if (reportPlayError && !aborted) setError(true);
            });
        } else {
            element.pause();
        }
    }

    function seek(seconds: number) {
        setPosition(seconds);
        if (mediaRef.current) mediaRef.current.currentTime = seconds;
    }

    return {
        mediaRef,
        playing,
        position,
        duration,
        error,
        toggle,
        seek,
        handlers: {
            onLoadStart: () => {
                setPlaying(false);
                setPosition(0);
                setDuration(0);
                setError(false);
            },
            onLoadedMetadata: readDuration,
            onDurationChange: readDuration,
            onTimeUpdate: (event) =>
                setPosition(event.currentTarget.currentTime),
            onPlay: (event) => {
                setPlaying(true);
                onPlay?.(event.currentTarget);
            },
            onPause: (event) => {
                setPlaying(false);
                if (resetOnPause && !event.currentTarget.ended)
                    event.currentTarget.currentTime = 0;
            },
            onEnded: () => setPlaying(false),
            onError: () => {
                setError(true);
                onDuration?.(null);
            },
        },
    };
}
