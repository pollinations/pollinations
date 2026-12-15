import { useRef, useState } from "react";
import { audioTime } from "../lib/audio-time.ts";
import { Button } from "../primitives/Button.tsx";
import { ExpandIcon, PauseIcon, PlayIcon } from "../primitives/icons/index.tsx";
import { Slider } from "../primitives/Slider.tsx";

const control =
    "polli:size-8! polli:min-h-0! polli:shrink-0 polli:bg-transparent! polli:p-0!";

export function VideoPlayer({ src }: { src: string }) {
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

    return (
        <div className="polli:relative polli:[&:fullscreen>video]:size-full polli:[&:fullscreen>video]:max-h-none">
            <video
                ref={video}
                src={src}
                playsInline
                // WebKit can leave paused clips blank with metadata alone. Blobs are already local.
                preload={src.startsWith("blob:") ? "auto" : "metadata"}
                onClick={toggle}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onTimeUpdate={(event) =>
                    setPosition(event.currentTarget.currentTime)
                }
                onDurationChange={(event) => {
                    const seconds = event.currentTarget.duration;
                    setDuration(Number.isFinite(seconds) ? seconds : 0);
                }}
                className="polli:block polli:h-auto polli:max-h-[min(70dvh,640px)] polli:w-auto polli:max-w-full polli:cursor-pointer polli:object-contain"
            >
                <track kind="captions" />
            </video>
            <div className="polli:@container polli:absolute polli:inset-x-2 polli:bottom-2">
                <div className="polli:flex polli:items-center polli:gap-3 polli:rounded-full polli:bg-surface-opaque/90 polli:p-1 polli:text-theme-text-strong polli:@max-[14rem]:w-fit">
                    <Button
                        size="icon"
                        intent="neutral"
                        aria-label={playing ? "Pause" : "Play"}
                        onClick={toggle}
                        className={control}
                    >
                        {playing ? (
                            <PauseIcon className="polli:size-4" />
                        ) : (
                            <PlayIcon className="polli:size-4" />
                        )}
                    </Button>
                    <div className="polli:flex polli:min-w-0 polli:flex-1 polli:items-center polli:gap-3 polli:@max-[14rem]:hidden">
                        <Slider
                            aria-label="Seek"
                            aria-valuetext={`${audioTime(position)} of ${audioTime(duration)}`}
                            min={0}
                            max={duration}
                            step={0.1}
                            value={position}
                            disabled={!duration}
                            onChange={(event) => {
                                const seconds =
                                    event.currentTarget.valueAsNumber;
                                setPosition(seconds);
                                if (video.current)
                                    video.current.currentTime = seconds;
                            }}
                            className="polli:min-w-0 polli:flex-1 polli:[&::-webkit-slider-thumb]:scale-65 polli:[&::-moz-range-thumb]:scale-65"
                        />
                        <span className="polli:shrink-0 polli:text-sm polli:tabular-nums">
                            {audioTime(position)} / {audioTime(duration)}
                        </span>
                        <Button
                            size="icon"
                            intent="neutral"
                            aria-label="Toggle fullscreen"
                            title="Toggle fullscreen"
                            onClick={fullscreen}
                            className={control}
                        >
                            <ExpandIcon className="polli:size-4" />
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    );
}
