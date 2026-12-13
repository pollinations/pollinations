// The gateway rejects image sides shorter than 16 px for every model.
export const minImageSide = 16;

export function imageDimensions(width: string, height: string) {
    const pixels = (value: string) =>
        value.trim() ? Number(value) : undefined;
    const size = { width: pixels(width), height: pixels(height) };
    const invalid = (value: number | undefined) =>
        value !== undefined &&
        (!Number.isInteger(value) || value < minImageSide);
    const side = invalid(size.width)
        ? "Width"
        : invalid(size.height)
          ? "Height"
          : null;
    return {
        size,
        error: side
            ? `${side} must be a whole number of at least ${minImageSide} px.`
            : null,
    };
}
