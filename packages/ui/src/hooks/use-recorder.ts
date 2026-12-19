import { useEffect, useRef, useState } from "react";
import {
    maxRecordingSamples,
    nextRecordingName,
    RECORDING_SAMPLE_RATE,
    recordedWav,
} from "../lib/recorded-wav.ts";

export type RecordingCapture = { stream: MediaStream; started: number };

export type RecorderState =
    | "idle"
    | "requesting"
    | RecordingCapture
    | "preparing";

export type UseRecorderOptions = {
    /** Record the camera too; audio-only otherwise. */
    video: boolean;
    /** Upload limit; recording stops before the file would exceed it. */
    maxBytes: number;
    /** Receives the finished recording. */
    onRecord: (file: File) => void;
    /** Mirrors busy state, e.g. to lock sibling upload controls. */
    onBusyChange?: (busy: boolean) => void;
};

export type UseRecorderValue = {
    /** "idle" | "requesting" | "preparing", or the live capture while recording. */
    state: RecorderState;
    /** False on browsers without MediaRecorder / getUserMedia. */
    available: boolean;
    /** Human-readable failure of the last attempt, "" when none. */
    error: string;
    /** True while the capture is live. */
    recording: boolean;
    /** True while waiting for permission or preparing the file. */
    waiting: boolean;
    /** Start when idle, stop when recording. */
    toggle: () => void;
};

/**
 * MediaRecorder state machine for one audio or video capture tile: requests
 * the mic/camera, records with a size limit derived from `maxBytes`, then
 * delivers the recording as a File (audio is re-encoded to WAV). Busy state is
 * mirrored through `onBusyChange`, and all tracks stop on unmount.
 */
export function useRecorder({
    video,
    maxBytes,
    onRecord,
    onBusyChange,
}: UseRecorderOptions): UseRecorderValue {
    const recorder = useRef<MediaRecorder | null>(null);
    const busy = useRef(false);
    const mounted = useRef(false);
    const busyCallback = useRef(onBusyChange);
    useEffect(() => {
        busyCallback.current = onBusyChange;
    }, [onBusyChange]);
    const [state, setState] = useState<RecorderState>("idle");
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

    async function record() {
        setError("");
        setState("requesting");
        busy.current = true;
        busyCallback.current?.(true);
        let stream: MediaStream | undefined;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: video || { channelCount: 1 },
                video,
            });
            if (!mounted.current) {
                for (const track of stream.getTracks()) track.stop();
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
                setState("preparing");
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
                    if (mounted.current) onRecord(file);
                } catch (cause) {
                    if (mounted.current)
                        setError(
                            cause instanceof Error
                                ? cause.message
                                : "Could not read the recording.",
                        );
                } finally {
                    if (mounted.current) {
                        setState("idle");
                        busy.current = false;
                        busyCallback.current?.(false);
                    }
                }
            };
            active.start(1000);
            setState({ stream, started });
        } catch (cause) {
            for (const track of stream?.getTracks() ?? []) track.stop();
            recorder.current = null;
            if (!mounted.current) return;
            setState("idle");
            busy.current = false;
            busyCallback.current?.(false);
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

    function toggle() {
        if (typeof state === "object") {
            if (recorder.current?.state === "recording")
                recorder.current.stop();
        } else void record();
    }

    return {
        state,
        available,
        error,
        recording: typeof state === "object",
        waiting: state === "requesting" || state === "preparing",
        toggle,
    };
}
