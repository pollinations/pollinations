import { useEffect, useRef, useState } from "react";
import type { RecordingCapture } from "./use-recorder.ts";

export type UseRecordingMeterOptions = RecordingCapture & {
    /** True for a camera capture: no audio meter, just the clock. */
    video: boolean;
};

export type UseRecordingMeterValue = {
    /** Attach to the camera <video> preview when `video` is set. */
    previewRef: React.RefObject<HTMLVideoElement | null>;
    /** Attach to the meter element; `--mic-level` is set on it. */
    meterRef: React.RefObject<HTMLSpanElement | null>;
    /** Elapsed whole seconds since the capture started. */
    seconds: number;
};

/**
 * Drives a live recording indicator: counts whole seconds since `started`,
 * feeds the camera stream into a video preview, and (unless reduced motion is
 * preferred) samples the mic RMS level into the `--mic-level` custom property
 * on the meter element. The clock also works when the meter is unavailable.
 */
export function useRecordingMeter({
    stream,
    started,
    video,
}: UseRecordingMeterOptions): UseRecordingMeterValue {
    const preview = useRef<HTMLVideoElement>(null);
    const meter = useRef<HTMLSpanElement>(null);
    const [seconds, setSeconds] = useState(0);

    useEffect(() => {
        const camera = preview.current;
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
                setSeconds(Math.floor((performance.now() - started) / 1000));
            },
            sample ? 100 : 250,
        );
        return () => {
            if (camera) camera.srcObject = null;
            window.clearInterval(timer);
            if (context) void context.close().catch(() => {});
        };
    }, [stream, started, video]);

    return { previewRef: preview, meterRef: meter, seconds };
}
