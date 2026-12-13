import { describe, expect, it } from "vitest";
import { stageMultipartUpload } from "../src/multipart-upload.ts";

const mockBucket = {
    async delete() {},
} as unknown as R2Bucket;

function chunkedMultipartRequest(
    boundary: string,
    header: string,
    totalPayloadBytes: number,
    chunkSize = 64 * 1024,
) {
    const encoder = new TextEncoder();
    const headerBytes = encoder.encode(header);
    const footerBytes = encoder.encode(`\r\n--${boundary}--\r\n`);
    const chunk = new Uint8Array(chunkSize).fill(0x61);
    let sentPayload = 0;
    let headerSent = false;
    let footerSent = false;
    let pulledBytes = 0;

    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (!headerSent) {
                headerSent = true;
                pulledBytes += headerBytes.byteLength;
                controller.enqueue(headerBytes);
                return;
            }
            if (sentPayload < totalPayloadBytes) {
                const nextLen = Math.min(
                    chunkSize,
                    totalPayloadBytes - sentPayload,
                );
                const slice =
                    nextLen === chunkSize ? chunk : chunk.subarray(0, nextLen);
                sentPayload += nextLen;
                pulledBytes += nextLen;
                controller.enqueue(slice);
                return;
            }
            if (!footerSent) {
                footerSent = true;
                pulledBytes += footerBytes.byteLength;
                controller.enqueue(footerBytes);
                controller.close();
            }
        },
    });

    const request = new Request("https://media.pollinations.ai/upload", {
        method: "POST",
        headers: {
            "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body: stream,
        // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
        duplex: "half",
    });

    return {
        request,
        getPulledBytes: () => pulledBytes,
    };
}

describe("stageMultipartUpload wire-byte cap", () => {
    it("aborts immediately with 413 on oversized ignored file part without draining remaining chunks", async () => {
        const boundary = "----testboundary1";
        const header =
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="ignored"; filename="big.bin"\r\n` +
            `Content-Type: application/octet-stream\r\n\r\n`;
        const totalPayload = 5 * 1024 * 1024; // 5 MiB
        const { request, getPulledBytes } = chunkedMultipartRequest(
            boundary,
            header,
            totalPayload,
        );

        await expect(
            stageMultipartUpload(request, mockBucket, 1024),
        ).rejects.toMatchObject({ status: 413 });

        // Must abort well before draining the full 5 MiB stream
        expect(getPulledBytes()).toBeLessThan(2 * 1024 * 1024);
    });

    it("aborts immediately with 413 on oversized text field without draining remaining chunks", async () => {
        const boundary = "----testboundary2";
        const header =
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="tags"\r\n\r\n`;
        const totalPayload = 5 * 1024 * 1024; // 5 MiB
        const { request, getPulledBytes } = chunkedMultipartRequest(
            boundary,
            header,
            totalPayload,
        );

        await expect(
            stageMultipartUpload(request, mockBucket, 1024),
        ).rejects.toMatchObject({ status: 413 });

        expect(getPulledBytes()).toBeLessThan(2 * 1024 * 1024);
    });

    it("stages a valid chunked multipart upload within maxSize", async () => {
        const boundary = "----testboundary3";
        const header =
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="hello.txt"\r\n` +
            `Content-Type: text/plain\r\n\r\n`;
        const { request } = chunkedMultipartRequest(boundary, header, 128, 64);

        const staged = await stageMultipartUpload(request, mockBucket, 1024);
        expect(staged.size).toBe(128);
        expect(staged.fileName).toBe("hello.txt");
        expect(staged.contentType).toBe("text/plain");
        expect(staged.bytes?.byteLength).toBe(128);
    });
});
