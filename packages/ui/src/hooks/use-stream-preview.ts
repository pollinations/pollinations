import { type RefObject, useEffect } from "react";

/** Shows a live stream, such as the camera, in a video element. */
export function useStreamPreview(
    stream: MediaStream | null,
    videoRef: RefObject<HTMLVideoElement | null>,
): void {
    useEffect(() => {
        const element = videoRef.current;
        if (!element) return;
        element.srcObject = stream;
        return () => {
            element.srcObject = null;
        };
    }, [stream, videoRef]);
}
