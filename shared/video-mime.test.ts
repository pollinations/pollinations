import { describe, expect, it } from "vitest";
import { detectVideoMimeType } from "./video-mime.ts";

const ftyp = [
    0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 105, 115,
    111, 109,
];
const mdat = [0, 0, 0, 9, 109, 100, 97, 116, 0];

function extendedFtyp(size: bigint = BigInt(ftyp.length + 8)): Uint8Array {
    const bytes = new Uint8Array(ftyp.length + 8);
    bytes.set([0, 0, 0, 1, 102, 116, 121, 112]);
    new DataView(bytes.buffer).setBigUint64(8, size);
    bytes.set(ftyp.slice(8), 16);
    return bytes;
}

function extendedMedia(size: bigint, payload: number[] = [0]): Uint8Array {
    const bytes = new Uint8Array([...ftyp, 0, 0, 0, 1, 109, 100, 97, 116]);
    const result = new Uint8Array(bytes.length + 8 + payload.length);
    result.set(bytes);
    new DataView(result.buffer).setBigUint64(bytes.length, size);
    result.set(payload, bytes.length + 8);
    return result;
}

describe("detectVideoMimeType", () => {
    it("accepts regular and extended-size media boxes", () => {
        expect(detectVideoMimeType(new Uint8Array([...ftyp, ...mdat]))).toBe(
            "video/mp4",
        );
        expect(detectVideoMimeType(extendedMedia(17n))).toBe("video/mp4");

        const padded = new Uint8Array(extendedMedia(17n).length + 5);
        padded.set(extendedMedia(17n), 5);
        expect(detectVideoMimeType(padded.subarray(5))).toBe("video/mp4");
    });

    it("accepts an extended-size ftyp box, including in a subarray", () => {
        const bytes = new Uint8Array([...extendedFtyp(), ...mdat]);
        expect(detectVideoMimeType(bytes)).toBe("video/mp4");

        const padded = new Uint8Array(bytes.length + 5);
        padded.set(bytes, 5);
        expect(detectVideoMimeType(padded.subarray(5))).toBe("video/mp4");
    });

    it("rejects incomplete or out-of-bounds extended-size ftyp boxes", () => {
        expect(
            detectVideoMimeType(
                new Uint8Array([...extendedFtyp().subarray(0, 23), ...mdat]),
            ),
        ).toBeNull();
        for (const size of [0n, 1n, 23n, 1000n, 2n ** 64n - 1n]) {
            expect(
                detectVideoMimeType(
                    new Uint8Array([...extendedFtyp(size), ...mdat]),
                ),
            ).toBeNull();
        }
    });

    it("rejects incomplete, empty or out-of-bounds extended media boxes", () => {
        expect(
            detectVideoMimeType(extendedMedia(17n).subarray(0, 35)),
        ).toBeNull();
        for (const size of [0n, 1n, 15n, 18n, 2n ** 64n - 1n]) {
            expect(detectVideoMimeType(extendedMedia(size))).toBeNull();
        }
        expect(detectVideoMimeType(extendedMedia(16n, []))).toBeNull();
        expect(detectVideoMimeType(new Uint8Array(ftyp))).toBeNull();
    });
});
