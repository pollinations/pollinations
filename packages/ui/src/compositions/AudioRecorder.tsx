import { useEffect, useRef } from "react";
import { useMediaRecorder } from "../hooks/use-media-recorder.ts";
import { useMicLevel } from "../hooks/use-mic-level.ts";
import { audioTime } from "../lib/audio-time.ts";
import {
    mediaActionTileClass,
    mediaTileTint,
} from "../lib/media-action-tile.ts";
import { MicIcon, VideoIcon } from "../primitives/icons/index.tsx";
import { Text } from "../primitives/Typography.tsx";

function RecordingIndicator({
    stream,
    seconds,
    video,
}: {
    stream: MediaStream | null;
    seconds: number;
    video: boolean;
}) {
    const preview = useRef<HTMLVideoElement>(null);
    const meter = useMicLevel(stream, !video);
    useEffect(() => {
        const camera = preview.current;
        if (camera) camera.srcObject = stream;
        return () => {
            if (camera) camera.srcObject = null;
        };
    }, [stream]);
    return (
        <>
            {video ? (
                <video
                    ref={preview}
                    autoPlay
                    muted
                    playsInline
                    aria-label="Camera preview"
                    className="polli:absolute polli:inset-0 polli:size-full polli:rounded-xl polli:object-cover"
                />
            ) : (
                <span
                    ref={meter}
                    className="polli-mic-meter"
                    aria-hidden="true"
                >
                    <i />
                    <i />
                    <MicIcon className="polli:size-6" />
                    <i />
                    <i />
                </span>
            )}
            <span
                className={
                    video
                        ? "polli:pointer-events-none polli:absolute polli:bottom-1.5 polli:left-1.5 polli:inline-flex polli:items-center polli:gap-1 polli:rounded polli:bg-[rgb(0_0_0/0.65)] polli:px-1 polli:text-[#fff] polli:tabular-nums"
                        : "polli:whitespace-nowrap polli:tabular-nums"
                }
            >
                {video ? (
                    <span
                        aria-hidden="true"
                        className="polli:size-2 polli:rounded-[1px] polli:bg-current"
                    />
                ) : (
                    "Stop "
                )}
                {audioTime(seconds)}
            </span>
        </>
    );
}

type RecorderProps = {
    onRecord: (file: File) => void;
    onBusyChange?: (busy: boolean) => void;
    maxBytes: number;
    disabled?: boolean;
    label?: string;
};

export function AudioRecorder(props: RecorderProps) {
    return <CaptureTile {...props} video={false} />;
}

export function VideoRecorder(props: RecorderProps) {
    return <CaptureTile {...props} video />;
}

function CaptureTile({
    onRecord,
    onBusyChange,
    maxBytes,
    disabled = false,
    video,
    label = video ? "Record video" : "Record audio",
}: RecorderProps & { video: boolean }) {
    const Icon = video ? VideoIcon : MicIcon;
    const { phase, stream, seconds, available, busy, error, start, stop } =
        useMediaRecorder({ video, maxBytes, onRecord, onBusyChange });
    if (!available) return null;
    const recording = phase === "recording";
    return (
        <div className="polli:flex polli:flex-col polli:items-start polli:gap-2">
            <button
                type="button"
                className={mediaActionTileClass(disabled || busy, recording)}
                {...mediaTileTint(video ? "video" : "audio")}
                aria-label={recording ? "Stop recording" : undefined}
                disabled={disabled || busy}
                onClick={() => {
                    if (recording) stop();
                    else void start();
                }}
            >
                {recording ? (
                    <RecordingIndicator
                        stream={stream}
                        seconds={seconds}
                        video={video}
                    />
                ) : (
                    <>
                        <Icon />
                        <span>
                            {phase === "preparing"
                                ? "Preparing…"
                                : phase === "requesting"
                                  ? "Waiting…"
                                  : label}
                        </span>
                    </>
                )}
            </button>
            {error && (
                <Text role="alert" size="sm">
                    {error}
                </Text>
            )}
        </div>
    );
}
