import { type RefObject, useEffect, useRef, useState } from "react";

const PREVIEWABLE_IMAGE_TYPES = new Set([
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
]);

export type UseImageThumbnailResult = {
    /** Attach to a square `<canvas>`; the cover-cropped thumbnail draws into it. */
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** False for image types browsers cannot reliably preview, or on failure. */
    canPreview: boolean;
};

/**
 * Draws a cover-cropped square thumbnail of an image file into a canvas,
 * instead of keeping a full-size object URL alive for a tiny preview.
 */
export function useImageThumbnail(
    file: File,
    size = 80,
): UseImageThumbnailResult {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const [canPreview, setCanPreview] = useState(() =>
        PREVIEWABLE_IMAGE_TYPES.has(file.type),
    );

    useEffect(() => {
        if (!PREVIEWABLE_IMAGE_TYPES.has(file.type)) {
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

                canvas.width = size;
                canvas.height = size;

                const scale = Math.max(
                    size / bitmap.width,
                    size / bitmap.height,
                );
                const width = bitmap.width * scale;
                const height = bitmap.height * scale;
                const x = (size - width) / 2;
                const y = (size - height) / 2;

                context.clearRect(0, 0, size, size);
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
    }, [file, size]);

    return { canvasRef, canPreview };
}
