export type ImageMimeType =
    | "image/png"
    | "image/jpeg"
    | "image/webp"
    | "image/gif"
    | "image/bmp";

// A payload that only repeats the first bytes of a signature is not the image
// the routes would label it as, so the header each format defines is checked
// where it is longer than its magic number.
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46];
const WEBP_SIGNATURE = [0x57, 0x45, 0x42, 0x50];
// GIF87a and GIF89a are the only defined versions; both start with "GIF8".
const GIF_PREFIX = [0x47, 0x49, 0x46, 0x38];
const BMP_SIGNATURE = [0x42, 0x4d];
// A BMP file header is 14 bytes and the DIB header that follows is at least
// 12; the DIB header size identifies a known BITMAP*HEADER layout.
const BMP_MIN_BYTES = 26;
const BMP_DIB_HEADER_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);

function startsWith(
    bytes: Uint8Array,
    signature: readonly number[],
    offset = 0,
): boolean {
    return signature.every((value, index) => bytes[offset + index] === value);
}

function bmpDibHeaderSize(bytes: Uint8Array): number {
    return (
        bytes[14] +
        bytes[15] * 0x100 +
        bytes[16] * 0x10000 +
        bytes[17] * 0x1000000
    );
}

export function detectImageMimeType(bytes: Uint8Array): ImageMimeType | null {
    if (startsWith(bytes, PNG_SIGNATURE)) return "image/png";
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return "image/jpeg";
    }
    if (
        startsWith(bytes, RIFF_SIGNATURE) &&
        startsWith(bytes, WEBP_SIGNATURE, 8)
    ) {
        return "image/webp";
    }
    if (
        startsWith(bytes, GIF_PREFIX) &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
    ) {
        return "image/gif";
    }
    if (
        bytes.length >= BMP_MIN_BYTES &&
        startsWith(bytes, BMP_SIGNATURE) &&
        BMP_DIB_HEADER_SIZES.has(bmpDibHeaderSize(bytes))
    ) {
        return "image/bmp";
    }
    return null;
}
