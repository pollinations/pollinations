import { Buffer } from "node:buffer";
import { UpstreamError } from "@shared/error.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import { fetchUserImage, MAX_IMAGE_SIZE, UserImageError } from "@/userImage.ts";

// A view, not a copy: callers hand it straight to a Response or Blob.
export function bufferToUint8Array(buffer: Buffer): Uint8Array<ArrayBuffer> {
    return new Uint8Array(
        buffer.buffer as ArrayBuffer,
        buffer.byteOffset,
        buffer.byteLength,
    );
}

export function base64ToBuffer(base64: string): Buffer {
    const input = base64
        .replace(/^data:[^,]+,/, "")
        .replace(/\s/g, "")
        .replace(/=+$/, "");
    if (!/^[A-Za-z0-9+/_-]*$/.test(input)) {
        throw UpstreamError.fromProvider(502, {
            message: "Invalid base64 image response",
        });
    }
    return Buffer.from(input, "base64");
}

export function detectMimeType(buffer: Uint8Array): string {
    return detectImageMimeType(buffer) ?? "image/jpeg";
}

export function readImageDimensions(
    buffer: Uint8Array,
    mimeType: string,
): { width: number; height: number } | null {
    const view = new DataView(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength,
    );
    const dimensions = (width: number, height: number) =>
        width > 0 && height > 0 ? { width, height } : null;

    if (mimeType === "image/png" && buffer.length >= 24) {
        return dimensions(view.getUint32(16), view.getUint32(20));
    }
    if (mimeType === "image/gif" && buffer.length >= 10) {
        return dimensions(view.getUint16(6, true), view.getUint16(8, true));
    }
    if (mimeType === "image/bmp" && buffer.length >= 26) {
        return dimensions(
            Math.abs(view.getInt32(18, true)),
            Math.abs(view.getInt32(22, true)),
        );
    }
    if (mimeType === "image/webp" && buffer.length >= 30) {
        const chunk = String.fromCharCode(...buffer.subarray(12, 16));
        if (chunk === "VP8X") {
            const width =
                1 + buffer[24] + (buffer[25] << 8) + (buffer[26] << 16);
            const height =
                1 + buffer[27] + (buffer[28] << 8) + (buffer[29] << 16);
            return dimensions(width, height);
        }
        if (chunk === "VP8 " && buffer.length >= 30) {
            return dimensions(
                view.getUint16(26, true) & 0x3fff,
                view.getUint16(28, true) & 0x3fff,
            );
        }
        if (chunk === "VP8L" && buffer[20] === 0x2f) {
            const bits = view.getUint32(21, true);
            return dimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
        }
    }
    if (mimeType === "image/jpeg" && buffer.length >= 4) {
        let offset = 2;
        while (offset + 8 < buffer.length) {
            if (buffer[offset] !== 0xff) {
                offset++;
                continue;
            }
            const marker = buffer[offset + 1];
            if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) {
                offset += 2;
                continue;
            }
            const segmentLength = view.getUint16(offset + 2);
            if (
                segmentLength < 2 ||
                offset + 2 + segmentLength > buffer.length
            ) {
                return null;
            }
            if (
                [
                    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb,
                    0xcd, 0xce, 0xcf,
                ].includes(marker) &&
                segmentLength >= 7
            ) {
                return dimensions(
                    view.getUint16(offset + 7),
                    view.getUint16(offset + 5),
                );
            }
            offset += 2 + segmentLength;
        }
    }
    return null;
}

/**
 * Downloads one user-supplied image for a generation request.
 *
 * Redirects are followed here, unlike the text path: an image URL pasted into
 * the `image` parameter is routinely a shortener or a CDN that redirects, and
 * refusing those would reject URLs that work today.
 */
export async function downloadUserImage(
    imageUrl: string,
    signal?: AbortSignal,
): Promise<{ buffer: Buffer; mimeType: string }> {
    const { bytes, mimeType } = await fetchUserImage(imageUrl, { signal });
    return {
        buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        mimeType,
    };
}

export async function downloadImageAsBase64(
    imageUrl: string,
    signal?: AbortSignal,
): Promise<{ base64: string; mimeType: string }> {
    const inline = canonicalInlineImage(imageUrl);
    if (inline) return inline;
    const { buffer, mimeType } = await downloadUserImage(imageUrl, signal);
    return { base64: buffer.toString("base64"), mimeType };
}

/**
 * Download a user-supplied image and return it inlined as a base64 data URI.
 * Some providers (Replicate, DashScope) fetch input URLs server-side and choke
 * on query strings, redirects, or missing extensions — downloading here and
 * passing data URIs avoids that.
 */
export async function toDataUri(url: string): Promise<string> {
    if (canonicalInlineImage(url)) return url;
    const { buffer, mimeType } = await downloadUserImage(url);
    return `data:${mimeType};base64,${buffer.toString("base64")}`;
}

function canonicalInlineImage(url: string) {
    // Multipart uploads are already canonical data URIs. Validate without
    // allocating another full decoded image and then encoding it again.
    const inline = /^data:([^;,\s]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(url);
    if (inline && inline[0] === url && inline[2].length % 4 === 0) {
        const [, mimeType, base64] = inline;
        const tail = base64.slice(-4);
        // Check padding bits too; other accepted encodings still normalize
        // through the existing decoder below.
        if (mimeType === mimeType.toLowerCase() && btoa(atob(tail)) === tail) {
            const padding = base64.endsWith("==")
                ? 2
                : base64.endsWith("=")
                  ? 1
                  : 0;
            const size = (base64.length / 4) * 3 - padding;
            if (size > MAX_IMAGE_SIZE) {
                throw new UserImageError(
                    `Image too large: ${size} bytes (max ${MAX_IMAGE_SIZE} bytes remaining). Please use a smaller image.`,
                    "image_too_large",
                );
            }
            return { mimeType, base64 };
        }
    }
    return null;
}
