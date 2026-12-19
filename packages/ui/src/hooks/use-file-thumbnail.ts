import { type RefObject, useEffect, useRef, useState } from "react";

/** Image types every browser can decode and draw to a canvas. */
export const THUMBNAIL_IMAGE_TYPES = new Set([
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
]);

export type FileThumbnailOptions = {
    /** Square thumbnail edge in device pixels. */
    size?: number;
};

export type FileThumbnail = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /** Still true while the file is a decodable image; the canvas fills once drawn. */
    previewable: boolean;
};

/**
 * Draws a cropped square thumbnail of an image file onto a canvas, scaled to
 * cover `size`. Reports `previewable: false` for other types and for images the
 * browser cannot decode, so callers can fall back to an icon.
 */
export function useFileThumbnail(
    file: File,
    { size = 80 }: FileThumbnailOptions = {},
): FileThumbnail {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [previewable, setPreviewable] = useState(() =>
        THUMBNAIL_IMAGE_TYPES.has(file.type),
    );

    useEffect(() => {
        if (!THUMBNAIL_IMAGE_TYPES.has(file.type)) {
            setPreviewable(false);
            return;
        }

        let cancelled = false;
        setPreviewable(true);

        async function draw() {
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
                    setPreviewable(false);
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

                context.clearRect(0, 0, size, size);
                context.drawImage(
                    bitmap,
                    (size - width) / 2,
                    (size - height) / 2,
                    width,
                    height,
                );
                bitmap.close();
            } catch {
                if (!cancelled) setPreviewable(false);
            }
        }

        void draw();

        return () => {
            cancelled = true;
        };
    }, [file, size]);

    return { canvasRef, previewable };
}
