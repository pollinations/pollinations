import { type SyntheticEvent, useRef, useState } from "react";

/** State and actions for a video with its own play, seek and fullscreen bar. */
export function useVideoControls() {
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

    /** Fullscreens the video's parent, so custom controls come with it. */
    function toggleFullscreen() {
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

    /** Spread onto the <video> element. */
    const videoProps = {
        ref: video,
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
        videoProps,
        playing,
        position,
        duration,
        toggle,
        seek,
        toggleFullscreen,
    };
}

export type UseVideoControlsResult = ReturnType<typeof useVideoControls>;
