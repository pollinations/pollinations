import {
    type RefCallback,
    type SyntheticEvent,
    useEffect,
    useRef,
    useState,
} from "react";

export type UseMediaPlaybackOptions = {
    /** Current source; a change re-arms the metadata timeout below. */
    src?: string;
    /** Pauses playback as soon as it turns true. */
    disabled?: boolean;
    /**
     * Clip length in seconds once known, or null when metadata never arrives
     * (some mobile browsers defer it until the first user gesture) or errors.
     */
    onDuration?: (seconds: number | null) => void;
    /** Rewind to 0 on pause, so the control acts as play/stop, not play/pause. */
    resetOnPause?: boolean;
    /**
     * Selector for a shared container (e.g. an upload tile): starting this
     * clip pauses every other audio/video inside a matching container.
     */
    exclusiveWithin?: string;
};

export type UseMediaPlaybackResult<T extends HTMLMediaElement> = {
    /** Callback ref for the `<audio>` or `<video>` element. */
    mediaRef: RefCallback<T>;
    playing: boolean;
    /** Playhead in seconds, updated on `timeupdate` and by `seek`. */
    position: number;
    /** Clip length in seconds; 0 while unknown or unbounded. */
    duration: number;
    /** Playback or loading failed; a fresh load clears it. */
    error: boolean;
    volume: number;
    muted: boolean;
    play: () => void;
    pause: () => void;
    toggle: () => void;
    seek: (seconds: number) => void;
    setVolume: (volume: number) => void;
    toggleMute: () => void;
    /** Fullscreen the element's parent, with the iOS WebKit fallback. */
    toggleFullscreen: () => void;
    /**
     * Element handlers driving the state above. Spread them all, or pick the
     * subset a control needs (e.g. only `onDurationChange`, not metadata).
     */
    handlers: {
        onLoadStart: () => void;
        onLoadedMetadata: (event: SyntheticEvent<T>) => void;
        onDurationChange: (event: SyntheticEvent<T>) => void;
        onTimeUpdate: (event: SyntheticEvent<T>) => void;
        onPlay: (event: SyntheticEvent<T>) => void;
        onPause: (event: SyntheticEvent<T>) => void;
        onEnded: () => void;
        onError: () => void;
        onVolumeChange: (event: SyntheticEvent<T>) => void;
    };
};

/** Playback state and controls shared by audio and video elements. */
export function useMediaPlayback<
    T extends HTMLMediaElement = HTMLMediaElement,
>({
    src,
    disabled = false,
    onDuration,
    resetOnPause = false,
    exclusiveWithin,
}: UseMediaPlaybackOptions = {}): UseMediaPlaybackResult<T> {
    const media = useRef<T | null>(null);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const [error, setError] = useState(false);
    const [volume, setVolumeState] = useState(1);
    const [muted, setMuted] = useState(false);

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

    function updateDuration(event: SyntheticEvent<T>) {
        const seconds = event.currentTarget.duration;
        const known = Number.isFinite(seconds) ? seconds : null;
        setDuration(known ?? 0);
        onDuration?.(known);
    }

    function play() {
        void media.current?.play().catch((cause: unknown) => {
            // A pause or new load interrupting play() is not a failure.
            if (!(cause instanceof DOMException && cause.name === "AbortError"))
                setError(true);
        });
    }

    function pause() {
        media.current?.pause();
    }

    function toggle() {
        const element = media.current;
        if (!element) return;
        if (element.paused) play();
        else pause();
    }

    function seek(seconds: number) {
        setPosition(seconds);
        if (media.current) media.current.currentTime = seconds;
    }

    function setVolume(next: number) {
        setVolumeState(next);
        if (media.current) media.current.volume = next;
    }

    function toggleMute() {
        const next = !muted;
        setMuted(next);
        if (media.current) media.current.muted = next;
    }

    function toggleFullscreen() {
        const clip = media.current;
        if (!clip) return;
        if (document.fullscreenElement) void document.exitFullscreen();
        else if (document.fullscreenEnabled)
            void clip.parentElement?.requestFullscreen();
        else if (
            "webkitEnterFullscreen" in clip &&
            typeof clip.webkitEnterFullscreen === "function"
        )
            clip.webkitEnterFullscreen();
    }

    return {
        mediaRef: (element) => {
            media.current = element;
        },
        playing,
        position,
        duration,
        error,
        volume,
        muted,
        play,
        pause,
        toggle,
        seek,
        setVolume,
        toggleMute,
        toggleFullscreen,
        handlers: {
            onLoadStart: () => {
                setPlaying(false);
                setPosition(0);
                setDuration(0);
                setError(false);
            },
            onLoadedMetadata: updateDuration,
            onDurationChange: updateDuration,
            onTimeUpdate: (event) =>
                setPosition(event.currentTarget.currentTime),
            onPlay: (event) => {
                setPlaying(true);
                const current = event.currentTarget;
                if (exclusiveWithin && current.closest(exclusiveWithin)) {
                    for (const other of current.ownerDocument.querySelectorAll<HTMLMediaElement>(
                        `${exclusiveWithin} :is(audio, video)`,
                    )) {
                        if (other !== current && !other.paused) other.pause();
                    }
                }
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
            onVolumeChange: (event) => {
                setVolumeState(event.currentTarget.volume);
                setMuted(event.currentTarget.muted);
            },
        },
    };
}
