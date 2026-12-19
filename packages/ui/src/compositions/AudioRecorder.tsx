import {
    type UseAudioRecorderResult,
    useAudioRecorder,
    useVideoRecorder,
} from "../hooks/use-audio-recorder.ts";
import { audioTime } from "../lib/audio-time.ts";
import {
    mediaActionTileClass,
    mediaTileTint,
} from "../lib/media-action-tile.ts";
import { MicIcon, VideoIcon } from "../primitives/icons/index.tsx";
import { Text } from "../primitives/Typography.tsx";

function RecordingIndicator({
    recorder,
    video,
}: {
    recorder: UseAudioRecorderResult;
    video: boolean;
}) {
    return (
        <>
            {video ? (
                <video
                    ref={recorder.previewRef}
                    autoPlay
                    muted
                    playsInline
                    aria-label="Camera preview"
                    className="polli:absolute polli:inset-0 polli:size-full polli:rounded-xl polli:object-cover"
                />
            ) : (
                <span
                    ref={recorder.meterRef}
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
                {audioTime(recorder.elapsedSeconds)}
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

export function AudioRecorder({
    disabled = false,
    label = "Record audio",
    ...options
}: RecorderProps) {
    const recorder = useAudioRecorder(options);
    return (
        <CaptureTile
            recorder={recorder}
            video={false}
            disabled={disabled}
            label={label}
        />
    );
}

export function VideoRecorder({
    disabled = false,
    label = "Record video",
    ...options
}: RecorderProps) {
    const recorder = useVideoRecorder(options);
    return (
        <CaptureTile
            recorder={recorder}
            video
            disabled={disabled}
            label={label}
        />
    );
}

function CaptureTile({
    recorder,
    video,
    disabled,
    label,
}: {
    recorder: UseAudioRecorderResult;
    video: boolean;
    disabled: boolean;
    label: string;
}) {
    const Icon = video ? VideoIcon : MicIcon;
    if (!recorder.available) return null;
    const recording = recorder.status === "recording";
    const waiting =
        recorder.status === "requesting" || recorder.status === "preparing";
    return (
        <div className="polli:flex polli:flex-col polli:items-start polli:gap-2">
            <button
                type="button"
                className={mediaActionTileClass(disabled || waiting, recording)}
                {...mediaTileTint(video ? "video" : "audio")}
                aria-label={recording ? "Stop recording" : undefined}
                disabled={disabled || waiting}
                onClick={() => {
                    if (recording) recorder.stop();
                    else void recorder.start();
                }}
            >
                {recording ? (
                    <RecordingIndicator recorder={recorder} video={video} />
                ) : (
                    <>
                        <Icon />
                        <span>
                            {recorder.status === "preparing"
                                ? "Preparing…"
                                : recorder.status === "requesting"
                                  ? "Waiting…"
                                  : label}
                        </span>
                    </>
                )}
            </button>
            {recorder.error && (
                <Text role="alert" size="sm">
                    {recorder.error}
                </Text>
            )}
        </div>
    );
}
