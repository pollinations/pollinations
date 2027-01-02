import { type RefObject, useEffect } from "react";

/**
 * Writes the stream's loudness, 0 to 1, to a CSS variable on the element,
 * without re-rendering. Does nothing when the visitor prefers reduced motion.
 */
export function useAudioLevel(
    stream: MediaStream | null,
    elementRef: RefObject<HTMLElement | null>,
    { cssVariable = "--mic-level" }: { cssVariable?: string } = {},
): void {
    useEffect(() => {
        if (!stream) return;
        let context: AudioContext | undefined;
        let timer: number | undefined;
        try {
            if (
                window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
                typeof AudioContext === "undefined"
            )
                return;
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
                elementRef.current?.style.setProperty(
                    cssVariable,
                    String(Math.min(1, rms * 8)),
                );
            }, 100);
        } catch {
            // Capture works without a live meter.
        }
        return () => {
            window.clearInterval(timer);
            if (context) void context.close().catch(() => {});
        };
    }, [stream, elementRef, cssVariable]);
}
