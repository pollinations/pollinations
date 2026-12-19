import { type SyntheticEvent, useEffect, useRef, useState } from "react";

export type UseMediaPlaybackOptions = {
    /** No metadata is awaited without a source. */
    src: string;
    /** Pause and stay paused while disabled. */
    disabled?: boolean;
    /** Receives the media duration in seconds, or null when unavailable. */
    onDuration?: (seconds: number | null) => void;
};

export type UseMediaPlaybackValue = {
    /** Attach to the <audio>/<video> element. */
    mediaRef: React.RefObject<HTMLMediaElement | null>;
    playing: boolean;
    /** Current playback position in seconds. */
    position: number;
    /** Known duration in seconds, 0 while unknown. */
    duration: number;
    /** True once loading failed. */
    error: boolean;
    /** Play when paused, pause when playing. */
    toggle: () => void;
    /** Event handlers to spread on the media element. */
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
 * Playback state for a small audio or video preview element. Tracks playing,
 * position, duration and load errors, plays/pauses on `toggle`, and rewinds
 * after a pause. Only one tile inside a `.polli-upload-tile` queue plays at a
 * time. Reports the duration (or its absence after a metadata timeout) through
 * `onDuration`.
 */
export function useMediaPlayback({
    src,
    disabled = false,
    onDuration,
}: UseMediaPlaybackOptions): UseMediaPlaybackValue {
    const media = useRef<HTMLMediaElement | null>(null);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const [error, setError] = useState(false);

    useEffect(() => {
        if (disabled) media.current?.pause();
    }, [disabled]);

    useEffect(() => {
        if (!src || !onDuration) return;
        // Some mobile browsers defer metadata until the first user gesture.
        const timer = window.setTimeout(() => {
            if (media.current && media.current.readyState < 1) onDuration(null);
        }, 5000);
        return () => window.clearTimeout(timer);
    }, [src, onDuration]);

    function updateDuration(event: SyntheticEvent<HTMLMediaElement>) {
        const seconds = event.currentTarget.duration;
        const known = Number.isFinite(seconds) ? seconds : null;
        setDuration(known ?? 0);
        onDuration?.(known);
    }

    function toggle() {
        const element = media.current;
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

    const handlers = {
        onLoadStart() {
            setPlaying(false);
            setPosition(0);
            setDuration(0);
            setError(false);
        },
        onLoadedMetadata: updateDuration,
        onDurationChange: updateDuration,
        onTimeUpdate(event: SyntheticEvent<HTMLMediaElement>) {
            setPosition(event.currentTarget.currentTime);
        },
        onPlay(event: SyntheticEvent<HTMLMediaElement>) {
            setPlaying(true);
            const current = event.currentTarget;
            if (current.closest(".polli-upload-tile")) {
                for (const other of current.ownerDocument.querySelectorAll<HTMLMediaElement>(
                    ".polli-upload-tile :is(audio, video)",
                )) {
                    if (other !== current && !other.paused) other.pause();
                }
            }
        },
        onPause(event: SyntheticEvent<HTMLMediaElement>) {
            setPlaying(false);
            if (!event.currentTarget.ended) event.currentTarget.currentTime = 0;
        },
        onEnded() {
            setPlaying(false);
        },
        onError() {
            setError(true);
            onDuration?.(null);
        },
    };

    return {
        mediaRef: media,
        playing,
        position,
        duration,
        error,
        toggle,
        handlers,
    };
}
