import {
    type RefCallback,
    type RefObject,
    useEffect,
    useRef,
    useState,
} from "react";
import {
    maxRecordingSamples,
    nextRecordingName,
    RECORDING_SAMPLE_RATE,
    recordedWav,
} from "../lib/recorded-wav.ts";

export type UseAudioRecorderOptions = {
    /** Called with the finished clip: WAV for audio, MP4/WebM for video. */
    onRecord: (file: File) => void;
    /** True from the permission request until the clip is ready or fails. */
    onBusyChange?: (busy: boolean) => void;
    /** Upload limit. Audio stops at the matching WAV length; video past it fails. */
    maxBytes: number;
};

export type RecorderStatus = "idle" | "requesting" | "recording" | "preparing";

export type UseAudioRecorderResult = {
    /** False until mounted in a browser that can capture this kind of clip. */
    available: boolean;
    status: RecorderStatus;
    busy: boolean;
    /** User-facing failure from the last attempt, "" when there is none. */
    error: string;
    /** Live capture stream while recording, for a camera preview. */
    stream: MediaStream | null;
    /** Whole seconds captured so far; 0 unless recording. */
    elapsedSeconds: number;
    /** Attach to the level-meter element; `--mic-level` (0..1) is set on it. */
    meterRef: RefCallback<HTMLElement>;
    /** Attach to a `<video>` to show the live camera stream while recording. */
    previewRef: RefObject<HTMLVideoElement | null>;
    start: () => Promise<void>;
    /** Finish and deliver the clip through `onRecord`. */
    stop: () => void;
    /** Discard the clip (or a pending permission request) without delivering it. */
    cancel: () => void;
};

function useCaptureRecorder(
    video: boolean,
    { onRecord, onBusyChange, maxBytes }: UseAudioRecorderOptions,
): UseAudioRecorderResult {
    const recorder = useRef<MediaRecorder | null>(null);
    const busy = useRef(false);
    const mounted = useRef(false);
    const cancelled = useRef(false);
    const busyCallback = useRef(onBusyChange);
    useEffect(() => {
        busyCallback.current = onBusyChange;
    }, [onBusyChange]);
    const recordCallback = useRef(onRecord);
    useEffect(() => {
        recordCallback.current = onRecord;
    }, [onRecord]);
    const meter = useRef<HTMLElement | null>(null);
    const previewRef = useRef<HTMLVideoElement | null>(null);
    const [status, setStatus] = useState<RecorderStatus>("idle");
    const [capture, setCapture] = useState<{
        stream: MediaStream;
        started: number;
    } | null>(null);
    const [elapsedSeconds, setElapsedSeconds] = useState(0);
    const [available, setAvailable] = useState(false);
    const [error, setError] = useState("");

    useEffect(() => {
        mounted.current = true;
        setAvailable(
            typeof MediaRecorder !== "undefined" &&
                (video || typeof OfflineAudioContext !== "undefined") &&
                !!navigator.mediaDevices?.getUserMedia,
        );
        return () => {
            mounted.current = false;
            for (const track of recorder.current?.stream.getTracks() ?? [])
                track.stop();
            if (busy.current) busyCallback.current?.(false);
        };
    }, [video]);

    // Elapsed clock, mic level meter and camera preview for the live capture.
    useEffect(() => {
        if (!capture) return;
        const { stream, started } = capture;
        const camera = previewRef.current;
        if (camera) camera.srcObject = stream;
        let context: AudioContext | undefined;
        let sample: (() => void) | undefined;
        try {
            if (
                !video &&
                !window.matchMedia("(prefers-reduced-motion: reduce)")
                    .matches &&
                typeof AudioContext !== "undefined"
            ) {
                context = new AudioContext();
                const analyser = context.createAnalyser();
                analyser.fftSize = 512;
                context.createMediaStreamSource(stream).connect(analyser);
                void context.resume().catch(() => {});
                const samples = new Float32Array(analyser.fftSize);
                sample = () => {
                    analyser.getFloatTimeDomainData(samples);
                    let sum = 0;
                    for (const value of samples) sum += value * value;
                    const rms = Math.sqrt(sum / samples.length);
                    meter.current?.style.setProperty(
                        "--mic-level",
                        String(Math.min(1, rms * 8)),
                    );
                };
            }
        } catch {
            // The clock and capture also work without a live meter.
        }
        const timer = window.setInterval(
            () => {
                sample?.();
                setElapsedSeconds(
                    Math.floor((performance.now() - started) / 1000),
                );
            },
            sample ? 100 : 250,
        );
        return () => {
            if (camera) camera.srcObject = null;
            window.clearInterval(timer);
            if (context) void context.close().catch(() => {});
        };
    }, [capture, video]);

    function finishBusy() {
        setCapture(null);
        setElapsedSeconds(0);
        setStatus("idle");
        busy.current = false;
        busyCallback.current?.(false);
    }

    async function start() {
        if (busy.current) return;
        cancelled.current = false;
        setError("");
        setStatus("requesting");
        busy.current = true;
        busyCallback.current?.(true);
        let stream: MediaStream | undefined;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: video || { channelCount: 1 },
                video,
            });
            if (!mounted.current || cancelled.current) {
                for (const track of stream.getTracks()) track.stop();
                if (mounted.current) finishBusy();
                return;
            }
            const mimeType =
                video &&
                [
                    'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
                    "video/mp4",
                    "video/webm",
                ].find((type) => MediaRecorder.isTypeSupported(type));
            const active = new MediaRecorder(
                stream,
                mimeType ? { mimeType } : undefined,
            );
            recorder.current = active;
            const chunks: Blob[] = [];
            let size = 0;
            let failed = false;
            const started = performance.now();
            const maxMilliseconds =
                (maxRecordingSamples(maxBytes) * 1000) / RECORDING_SAMPLE_RATE;
            active.ondataavailable = ({ data }) => {
                size += data.size;
                if (!video || size <= maxBytes) chunks.push(data);
                if (
                    (video
                        ? size > maxBytes
                        : performance.now() - started >= maxMilliseconds) &&
                    active.state === "recording"
                )
                    active.stop();
            };
            active.onerror = () => {
                failed = true;
            };
            active.onstop = async () => {
                for (const track of active.stream.getTracks()) track.stop();
                recorder.current = null;
                if (!mounted.current) return;
                if (cancelled.current) {
                    finishBusy();
                    return;
                }
                setCapture(null);
                setElapsedSeconds(0);
                setStatus("preparing");
                try {
                    if (failed || !size)
                        throw new Error(
                            "No usable media was recorded. Try recording again.",
                        );
                    if (video && size > maxBytes)
                        throw new Error(
                            "Recording exceeded the upload limit. Try a shorter recording.",
                        );
                    const blob = new Blob(chunks, {
                        type: active.mimeType.split(";")[0],
                    });
                    const file = video
                        ? new File(
                              [blob],
                              nextRecordingName(
                                  blob.type === "video/mp4" ? "mp4" : "webm",
                              ),
                              { type: blob.type },
                          )
                        : await recordedWav(blob, maxBytes);
                    if (mounted.current && !cancelled.current)
                        recordCallback.current(file);
                } catch (cause) {
                    if (mounted.current && !cancelled.current)
                        setError(
                            cause instanceof Error
                                ? cause.message
                                : "Could not read the recording.",
                        );
                } finally {
                    if (mounted.current) finishBusy();
                }
            };
            active.start(1000);
            setCapture({ stream, started });
            setStatus("recording");
        } catch (cause) {
            for (const track of stream?.getTracks() ?? []) track.stop();
            recorder.current = null;
            if (!mounted.current) return;
            finishBusy();
            if (cancelled.current) return;
            setError(
                cause instanceof DOMException &&
                    cause.name === "NotAllowedError"
                    ? video
                        ? "Camera or microphone access was denied. Allow access or import a video."
                        : "Microphone access was denied. Allow it in your browser or upload a file."
                    : cause instanceof Error
                      ? cause.message
                      : "Could not start recording.",
            );
        }
    }

    function stop() {
        if (recorder.current?.state === "recording") recorder.current.stop();
    }

    function cancel() {
        cancelled.current = true;
        stop();
    }

    return {
        available,
        status,
        busy: status !== "idle",
        error,
        stream: capture?.stream ?? null,
        elapsedSeconds,
        meterRef: (element) => {
            meter.current = element;
        },
        previewRef,
        start,
        stop,
        cancel,
    };
}

/** Microphone capture delivering a PCM WAV file, capped by `maxBytes`. */
export function useAudioRecorder(
    options: UseAudioRecorderOptions,
): UseAudioRecorderResult {
    return useCaptureRecorder(false, options);
}

/** Camera + microphone capture delivering an MP4 (or WebM) file. */
export function useVideoRecorder(
    options: UseAudioRecorderOptions,
): UseAudioRecorderResult {
    return useCaptureRecorder(true, options);
}
