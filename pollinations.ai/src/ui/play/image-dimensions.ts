/** Minimum side length accepted by the image API. */
export const MIN_IMAGE_DIMENSION = 16;

function parseDimension(raw: string): { value?: number; invalid: boolean } {
    const trimmed = raw.trim();
    if (!trimmed) return { invalid: false };
    const value = Number(trimmed);
    if (!Number.isInteger(value) || value < MIN_IMAGE_DIMENSION) {
        return { invalid: true };
    }
    return { value, invalid: false };
}

/** Parse the optional Playground width and height fields; blank means Auto. */
export function imageDimensions(width: string, height: string) {
    const parsedWidth = parseDimension(width);
    const parsedHeight = parseDimension(height);
    const widthError = parsedWidth.invalid
        ? `Width must be a whole number of at least ${MIN_IMAGE_DIMENSION} px.`
        : null;
    const heightError = parsedHeight.invalid
        ? `Height must be a whole number of at least ${MIN_IMAGE_DIMENSION} px.`
        : null;
    const error =
        widthError && heightError
            ? `Width and height must be whole numbers of at least ${MIN_IMAGE_DIMENSION} px.`
            : (widthError ?? heightError);
    return {
        width: parsedWidth.value,
        height: parsedHeight.value,
        widthError,
        heightError,
        error,
    };
}
