import { useEffect, useRef, useState } from "react";
import {
    maxRecordingSamples,
    nextRecordingName,
    RECORDING_SAMPLE_RATE,
    recordedWav,
} from "../lib/recorded-wav.ts";

export type MediaRecorderPhase =
    | "idle"
    | "requesting"
    | "recording"
    | "preparing";

export type MediaRecorderOptions = {
    /** Record video with sound instead of audio only. */
    video?: boolean;
    maxBytes: number;
    onRecord: (file: File) => void;
    onBusyChange?: (busy: boolean) => void;
};

export type MediaRecorderResult = {
    phase: MediaRecorderPhase;
    /** Live capture while recording, for the preview and level meter. */
    stream: MediaStream | null;
    startedAt: number | null;
    /** Whole seconds since the recording started. */
    seconds: number;
    /** False when this browser cannot record at all; hide the control then. */
    available: boolean;
    /** True between start() and the finished file, including preparation. */
    busy: boolean;
    error: string;
    start: () => Promise<void>;
    stop: () => void;
};

function deniedMessage(video: boolean): string {
    return video
        ? "Camera or microphone access was denied. Allow access or import a video."
        : "Microphone access was denied. Allow it in your browser or upload a file.";
}

/**
 * Records audio or video with the browser's MediaRecorder and hands back a
 * File: a WAV for audio, the recorder's own container for video. Stops itself
 * at the size limit so a long take cannot exceed the upload budget.
 */
export function useMediaRecorder({
    video = false,
    maxBytes,
    onRecord,
    onBusyChange,
}: MediaRecorderOptions): MediaRecorderResult {
    const recorder = useRef<MediaRecorder | null>(null);
    const busy = useRef(false);
    const mounted = useRef(false);
    const busyCallback = useRef(onBusyChange);
    const recordCallback = useRef(onRecord);
    useEffect(() => {
        busyCallback.current = onBusyChange;
        recordCallback.current = onRecord;
    }, [onBusyChange, onRecord]);
    const [phase, setPhase] = useState<MediaRecorderPhase>("idle");
    const [capture, setCapture] = useState<{
        stream: MediaStream;
        started: number;
    } | null>(null);
    const [seconds, setSeconds] = useState(0);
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

    useEffect(() => {
        if (phase !== "recording" || !capture) return;
        const timer = setInterval(
            () =>
                setSeconds(
                    Math.floor((performance.now() - capture.started) / 1000),
                ),
            250,
        );
        return () => clearInterval(timer);
    }, [phase, capture]);

    async function start() {
        setError("");
        setPhase("requesting");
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
                setCapture(null);
                setPhase("preparing");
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
                    if (mounted.current) recordCallback.current(file);
                } catch (cause) {
                    if (mounted.current)
                        setError(
                            cause instanceof Error
                                ? cause.message
                                : "Could not read the recording.",
                        );
                } finally {
                    if (mounted.current) {
                        setPhase("idle");
                        busy.current = false;
                        busyCallback.current?.(false);
                    }
                }
            };
            active.start(1000);
            setSeconds(0);
            setCapture({ stream, started });
            setPhase("recording");
        } catch (cause) {
            for (const track of stream?.getTracks() ?? []) track.stop();
            recorder.current = null;
            if (!mounted.current) return;
            setCapture(null);
            setPhase("idle");
            busy.current = false;
            busyCallback.current?.(false);
            setError(
                cause instanceof DOMException &&
                    cause.name === "NotAllowedError"
                    ? deniedMessage(video)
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
        phase,
        stream: capture?.stream ?? null,
        startedAt: capture?.started ?? null,
        seconds,
        available,
        busy: phase === "requesting" || phase === "preparing",
        error,
        start,
        stop,
    };
}
