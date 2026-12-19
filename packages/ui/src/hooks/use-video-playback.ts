import { type SyntheticEvent, useRef, useState } from "react";

export type UseVideoPlaybackValue = {
    /** Attach to the <video> element. */
    videoRef: React.RefObject<HTMLVideoElement | null>;
    playing: boolean;
    /** Current playback position in seconds. */
    position: number;
    /** Known duration in seconds, 0 while unknown. */
    duration: number;
    /** Play when paused, pause when playing. */
    toggle: () => void;
    /** Jump to a position in seconds. */
    seek: (seconds: number) => void;
    /** Toggle the browser's fullscreen for the video's container. */
    fullscreen: () => void;
    /** Event handlers to spread on the video element. */
    handlers: {
        onPlay: () => void;
        onPause: () => void;
        onTimeUpdate: (event: SyntheticEvent<HTMLVideoElement>) => void;
        onDurationChange: (event: SyntheticEvent<HTMLVideoElement>) => void;
    };
};

/**
 * Playback state and controls for a full video player: play/pause, position
 * and duration tracking, seeking, and fullscreen with the WebKit fallback.
 */
export function useVideoPlayback(): UseVideoPlaybackValue {
    const video = useRef<HTMLVideoElement>(null);
    const [playing, setPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);

    function toggle() {
        const clip = video.current;
        if (!clip) return;
        if (clip.paused) void clip.play().catch(() => {});
        else clip.pause();
    }

    function seek(seconds: number) {
        setPosition(seconds);
        if (video.current) video.current.currentTime = seconds;
    }

    function fullscreen() {
        const clip = video.current;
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

    const handlers = {
        onPlay() {
            setPlaying(true);
        },
        onPause() {
            setPlaying(false);
        },
        onTimeUpdate(event: SyntheticEvent<HTMLVideoElement>) {
            setPosition(event.currentTarget.currentTime);
        },
        onDurationChange(event: SyntheticEvent<HTMLVideoElement>) {
            const seconds = event.currentTarget.duration;
            setDuration(Number.isFinite(seconds) ? seconds : 0);
        },
    };

    return {
        videoRef: video,
        playing,
        position,
        duration,
        toggle,
        seek,
        fullscreen,
        handlers,
    };
}
