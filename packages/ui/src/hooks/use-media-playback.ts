import {
    type SyntheticEvent,
    useCallback,
    useEffect,
    useRef,
    useState,
} from "react";

export type UseMediaPlaybackOptions = {
    src: string;
    /** Pauses the media while true. */
    disabled?: boolean;
    /** The clip length in seconds, or null when the browser cannot tell. */
    onDuration?: (seconds: number | null) => void;
    /** Playing pauses other media inside elements matching this selector. */
    exclusiveWithin?: string;
};

/** A play/stop preview: stopping rewinds to the start. */
export function useMediaPlayback({
    src,
    disabled = false,
    onDuration,
    exclusiveWithin,
}: UseMediaPlaybackOptions) {
    const media = useRef<HTMLMediaElement | null>(null);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const [error, setError] = useState(false);
    const ref = useCallback((element: HTMLMediaElement | null) => {
        media.current = element;
    }, []);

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
        if (!element.paused) return element.pause();
        if (disabled) return;
        void element.play().catch((cause: unknown) => {
            if (!(cause instanceof DOMException && cause.name === "AbortError"))
                setError(true);
        });
    }

    /** Spread onto the <audio> or <video> element. */
    const mediaProps = {
        ref,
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
            if (!exclusiveWithin || !current.closest(exclusiveWithin)) return;
            for (const other of current.ownerDocument.querySelectorAll<HTMLMediaElement>(
                `${exclusiveWithin} :is(audio, video)`,
            )) {
                if (other !== current && !other.paused) other.pause();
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

    return { mediaProps, playing, position, duration, error, toggle };
}

export type UseMediaPlaybackResult = ReturnType<typeof useMediaPlayback>;
