import { useEffect, useRef, useState } from "react";

const PREVIEWABLE_IMAGE_TYPES = new Set([
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
]);

/**
 * Draws a square, centre-cropped thumbnail of an image file on a canvas.
 * `canPreview` is false for other files and images that fail to decode.
 */
export function useImageThumbnail(
    file: File,
    { size = 80 }: { size?: number } = {},
) {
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

        void draw();

        return () => {
            cancelled = true;
        };
    }, [file, size]);

    return { canvasRef, canPreview };
}

export type UseImageThumbnailResult = ReturnType<typeof useImageThumbnail>;
