import { useEffect, useRef, useState } from "react";

const PREVIEWABLE_IMAGE_TYPES = new Set([
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
]);

const PREVIEW_SIZE = 80;

/** True when the file type can be drawn as a thumbnail. */
export function isPreviewableImage(file: File): boolean {
    return PREVIEWABLE_IMAGE_TYPES.has(file.type);
}

export type UseImageThumbnailValue = {
    /** Attach to the <canvas>; the thumbnail is drawn into it. */
    canvasRef: React.RefObject<HTMLCanvasElement | null>;
    /** False while decoding or when the type can't be previewed: show a placeholder. */
    canPreview: boolean;
    /** Square edge length of the canvas in pixels. */
    size: number;
};

/**
 * Draws a cover-cropped square thumbnail of a previewable image file into a
 * canvas. Falls back (`canPreview: false`) for other types and decode errors.
 */
export function useImageThumbnail(file: File): UseImageThumbnailValue {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [canPreview, setCanPreview] = useState(() =>
        isPreviewableImage(file),
    );

    useEffect(() => {
        if (!isPreviewableImage(file)) {
            setCanPreview(false);
            return;
        }

        let cancelled = false;
        setCanPreview(true);

        async function drawPreview() {
            try {
                const bitmap = await createImageBitmap(file);
                if (cancelled) {
                    bitmap.close();
                    return;
                }

                const canvas = canvasRef.current;
                const context = canvas?.getContext("2d");
                if (!canvas || !context) {
                    bitmap.close();
                    setCanPreview(false);
                    return;
                }

                canvas.width = PREVIEW_SIZE;
                canvas.height = PREVIEW_SIZE;

                const scale = Math.max(
                    PREVIEW_SIZE / bitmap.width,
                    PREVIEW_SIZE / bitmap.height,
                );
                const width = bitmap.width * scale;
                const height = bitmap.height * scale;
                const x = (PREVIEW_SIZE - width) / 2;
                const y = (PREVIEW_SIZE - height) / 2;

                context.clearRect(0, 0, PREVIEW_SIZE, PREVIEW_SIZE);
                context.drawImage(bitmap, x, y, width, height);
                bitmap.close();
            } catch {
                if (!cancelled) setCanPreview(false);
            }
        }

        void drawPreview();

        return () => {
            cancelled = true;
        };
    }, [file]);

    return { canvasRef, canPreview, size: PREVIEW_SIZE };
}
