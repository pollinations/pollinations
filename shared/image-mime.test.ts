import { describe, expect, it } from "vitest";
import { detectImageMimeType } from "./image-mime.ts";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

describe("detectImageMimeType", () => {
    it("detects each supported format from its full signature", () => {
        expect(
            detectImageMimeType(
                bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0),
            ),
        ).toBe("image/png");
        expect(detectImageMimeType(text("GIF89a\u0001\u0000"))).toBe(
            "image/gif",
        );
        expect(detectImageMimeType(text("GIF87a\u0001\u0000"))).toBe(
            "image/gif",
        );
    });

    it("does not accept text that merely starts with a signature prefix", () => {
        expect(
            detectImageMimeType(text("GIF not an image, just a log line")),
        ).toBeNull();
        expect(detectImageMimeType(text("BMW is a car"))).toBeNull();
        expect(detectImageMimeType(bytes(0x42, 0x4d))).toBeNull();
    });

    it("does not accept a PNG cut off inside its signature", () => {
        // The PNG signature is 8 bytes; its first 4 alone are not a PNG.
        expect(detectImageMimeType(bytes(0x89, 0x50, 0x4e, 0x47))).toBeNull();
        expect(
            detectImageMimeType(
                bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a),
            ),
        ).toBeNull();
    });

    it("detects a BMP from its file and DIB headers", () => {
        // A 14-byte file header ("BM", file size, reserved, pixel offset)
        // followed by a BITMAPINFOHEADER's 40-byte size.
        const bmp = new Uint8Array(26);
        bmp.set([0x42, 0x4d, 0x36, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0]);
        bmp[14] = 0x28;
        expect(detectImageMimeType(bmp)).toBe("image/bmp");
    });

    it("still reads the other supported formats", () => {
        expect(
            detectImageMimeType(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10)),
        ).toBe("image/jpeg");
        const webp = bytes(
            0x52,
            0x49,
            0x46,
            0x46,
            0x24,
            0x00,
            0x00,
            0x00,
            0x57,
            0x45,
            0x42,
            0x50,
        );
        expect(detectImageMimeType(webp)).toBe("image/webp");
    });
});
