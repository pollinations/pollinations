import { useEffect, useRef, useState } from "react";
import {
    maxRecordingSamples,
    nextRecordingName,
    RECORDING_SAMPLE_RATE,
    recordedWav,
} from "../lib/recorded-wav.ts";

export type UseMediaRecorderOptions = {
    /** Records camera and microphone; otherwise the microphone alone, as WAV. */
    video?: boolean;
    maxBytes: number;
    onRecord: (file: File) => void;
    /** True from the permission prompt until the file is ready. */
    onBusyChange?: (busy: boolean) => void;
};

export type UseMediaRecorderResult = {
    /** False where the browser cannot record. */
    available: boolean;
    status: "idle" | "requesting" | "recording" | "preparing";
    /** The live stream while recording. */
    capture: { stream: MediaStream; startedAt: number } | null;
    error: string;
    start: () => Promise<void>;
    stop: () => void;
};

type State =
    | "idle"
    | "requesting"
    | "preparing"
    | { stream: MediaStream; startedAt: number };

export function useMediaRecorder({
    video = false,
    maxBytes,
    onRecord,
    onBusyChange,
}: UseMediaRecorderOptions): UseMediaRecorderResult {
    const recorder = useRef<MediaRecorder | null>(null);
    const busy = useRef(false);
    const mounted = useRef(false);
    const busyCallback = useRef(onBusyChange);
    useEffect(() => {
        busyCallback.current = onBusyChange;
    }, [onBusyChange]);
    const [state, setState] = useState<State>("idle");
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

    async function start() {
        // One capture at a time: a second stream would outlive stop().
        if (busy.current) return;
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
            const startedAt = performance.now();
            const maxMilliseconds =
                (maxRecordingSamples(maxBytes) * 1000) / RECORDING_SAMPLE_RATE;
            active.ondataavailable = ({ data }) => {
                size += data.size;
                if (!video || size <= maxBytes) chunks.push(data);
                if (
                    (video
                        ? size > maxBytes
                        : performance.now() - startedAt >= maxMilliseconds) &&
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
            setState({ stream, startedAt });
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

    function stop() {
        if (recorder.current?.state === "recording") recorder.current.stop();
    }

    return {
        available,
        status: typeof state === "object" ? "recording" : state,
        capture: typeof state === "object" ? state : null,
        error,
        start,
        stop,
    };
}
