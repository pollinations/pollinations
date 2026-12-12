export type VideoMimeType = "video/mp4";

/** Detect the MP4 container returned by Pollinations video routes. */
export function detectVideoMimeType(bytes: Uint8Array): VideoMimeType | null {
    // ISO base media files (MP4 and compatible brands) start with a box size,
    // followed by the `ftyp` box marker.
    if (bytes.length < 16) return null;
    if (
        bytes[4] !== 0x66 ||
        bytes[5] !== 0x74 ||
        bytes[6] !== 0x79 ||
        bytes[7] !== 0x70
    ) {
        return null;
    }

    let boxHeaderSize = 8;
    let boxSize =
        bytes[0] * 0x1000000 + bytes[1] * 0x10000 + bytes[2] * 0x100 + bytes[3];
    if (boxSize === 1) {
        boxHeaderSize = 16;
        if (bytes.length < boxHeaderSize + 8) return null;
        const extendedSize = new DataView(
            bytes.buffer,
            bytes.byteOffset + 8,
            8,
        ).getBigUint64(0);
        if (extendedSize > BigInt(bytes.length)) return null;
        boxSize = Number(extendedSize);
    }
    // An ftyp box contains its header, major brand, and minor version. A
    // truncated or oversized first box is not a valid MP4 payload.
    if (boxSize < boxHeaderSize + 8 || boxSize > bytes.length) return null;

    // A brand header alone is not media. Walk the remaining ISO-BMFF boxes
    // and require a complete media-bearing `moov` or `mdat` box. This catches
    // truncated/placeholder payloads without attempting codec-level parsing.
    let offset = boxSize;
    let hasMediaBox = false;
    while (offset < bytes.length) {
        if (offset + 8 > bytes.length) return null;
        let size =
            bytes[offset] * 0x1000000 +
            bytes[offset + 1] * 0x10000 +
            bytes[offset + 2] * 0x100 +
            bytes[offset + 3];
        const type = String.fromCharCode(
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        );
        if (size === 0) {
            if (
                offset + 8 < bytes.length &&
                (type === "moov" || type === "mdat" || type === "moof")
            ) {
                hasMediaBox = true;
            }
            break;
        }
        let headerSize = 8;
        if (size === 1) {
            headerSize = 16;
            if (offset + headerSize > bytes.length) return null;
            const extendedSize = new DataView(
                bytes.buffer,
                bytes.byteOffset + offset + 8,
                8,
            ).getBigUint64(0);
            if (extendedSize > BigInt(bytes.length - offset)) return null;
            size = Number(extendedSize);
        }
        if (size < headerSize || offset + size > bytes.length) return null;
        if (
            size > headerSize &&
            (type === "moov" || type === "mdat" || type === "moof")
        ) {
            hasMediaBox = true;
        }
        offset += size;
    }
    return hasMediaBox ? "video/mp4" : null;
}
