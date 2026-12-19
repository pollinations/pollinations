import { type RefObject, useEffect, useRef } from "react";

/**
 * Drives the `--mic-level` CSS variable of the returned element from a live
 * capture stream, for a recording meter. Writes the variable directly rather
 * than re-rendering on every sample; does nothing when the browser has no
 * AudioContext or the visitor prefers reduced motion.
 */
export function useMicLevel(
    stream: MediaStream | null,
    enabled = true,
): RefObject<HTMLSpanElement | null> {
    const meterRef = useRef<HTMLSpanElement | null>(null);

    useEffect(() => {
        if (
            !stream ||
            !enabled ||
            window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
            typeof AudioContext === "undefined"
        )
            return;

        let context: AudioContext | undefined;
        let timer = 0;
        try {
            context = new AudioContext();
            const analyser = context.createAnalyser();
            analyser.fftSize = 512;
            context.createMediaStreamSource(stream).connect(analyser);
            void context.resume().catch(() => {});
            const samples = new Float32Array(analyser.fftSize);
            timer = window.setInterval(() => {
                analyser.getFloatTimeDomainData(samples);
                let sum = 0;
                for (const value of samples) sum += value * value;
                const rms = Math.sqrt(sum / samples.length);
                meterRef.current?.style.setProperty(
                    "--mic-level",
                    String(Math.min(1, rms * 8)),
                );
            }, 100);
        } catch {
            // The clock and capture also work without a live meter.
        }

        return () => {
            window.clearInterval(timer);
            if (context) void context.close().catch(() => {});
        };
    }, [stream, enabled]);

    return meterRef;
}
