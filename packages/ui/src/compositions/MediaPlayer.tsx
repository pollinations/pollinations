import type { ReactNode } from "react";
import { useMediaPlayback } from "../hooks/use-media-playback.ts";
import { audioTime } from "../lib/audio-time.ts";
import { cn } from "../lib/cn.ts";
import {
    mediaActionTileClass,
    mediaTileTint,
    type TileModality,
} from "../lib/media-action-tile.ts";
import { PlayIcon } from "../primitives/icons/index.tsx";

type MediaPlayerProps = {
    src: string;
    label: string;
    disabled?: boolean;
    tileModality?: TileModality;
    onDuration?: (seconds: number | null) => void;
    children?: ReactNode;
    video?: boolean;
};

export function MediaPlayer({
    src,
    label,
    disabled = false,
    tileModality = "audio",
    onDuration,
    children,
    video = false,
}: MediaPlayerProps) {
    const playback = useMediaPlayback({
        src,
        disabled,
        onDuration,
        resetOnPause: true,
        exclusiveWithin: ".polli-upload-tile",
    });
    const Element = video ? "video" : "audio";
    const { playing, position, duration, error } = playback;
    return (
        <div className="polli:relative polli:size-20">
            <Element
                ref={playback.mediaRef}
                src={src ? (video ? `${src}#t=0.001` : src) : undefined}
                playsInline={video || undefined}
                className={
                    video
                        ? "polli:pointer-events-none polli:absolute polli:inset-0 polli:size-full polli:rounded-xl polli:object-cover"
                        : undefined
                }
                preload="metadata"
                aria-label={label}
                onLoadStart={playback.handlers.onLoadStart}
                onLoadedMetadata={playback.handlers.onLoadedMetadata}
                onDurationChange={playback.handlers.onDurationChange}
                onTimeUpdate={playback.handlers.onTimeUpdate}
                onPlay={playback.handlers.onPlay}
                onPause={playback.handlers.onPause}
                onEnded={playback.handlers.onEnded}
                onError={playback.handlers.onError}
            />
            <button
                type="button"
                className={cn(
                    mediaActionTileClass(disabled || error),
                    "polli:isolate polli:border-solid",
                    video && "polli:bg-transparent polli:hover:bg-transparent",
                )}
                {...mediaTileTint(tileModality)}
                title={label}
                aria-label={
                    error
                        ? `Preview unavailable for ${label}`
                        : `${playing ? "Stop" : "Play"} ${label}`
                }
                disabled={disabled || error}
                onClick={playback.toggle}
            >
                {children && (
                    <span
                        aria-hidden="true"
                        className="polli:pointer-events-none polli:absolute polli:inset-0 polli:-z-10 polli:opacity-40"
                    >
                        {children}
                    </span>
                )}
                {error ? (
                    <span
                        className={
                            video
                                ? "polli:rounded polli:bg-[rgb(0_0_0/0.75)] polli:px-1 polli:text-[#fff]"
                                : undefined
                        }
                    >
                        Preview unavailable
                    </span>
                ) : (
                    <>
                        {video ? (
                            <span
                                aria-hidden="true"
                                className="polli:pointer-events-none polli:absolute polli:bottom-1.5 polli:left-1.5 polli:grid polli:size-5 polli:place-items-center polli:rounded-full polli:bg-[rgb(0_0_0/0.65)] polli:text-[#fff]"
                            >
                                {playing ? (
                                    <span className="polli:size-2 polli:rounded-[1px] polli:bg-current" />
                                ) : (
                                    <PlayIcon className="polli:size-4" />
                                )}
                            </span>
                        ) : playing ? (
                            <span
                                aria-hidden="true"
                                className="polli:m-1 polli:size-4 polli:rounded-sm polli:bg-[var(--polli-media-icon,currentColor)]"
                            />
                        ) : (
                            <PlayIcon />
                        )}
                        {!video && (
                            <span className="polli:tabular-nums">
                                {audioTime(playing ? position : duration)}
                            </span>
                        )}
                    </>
                )}
            </button>
        </div>
    );
}
