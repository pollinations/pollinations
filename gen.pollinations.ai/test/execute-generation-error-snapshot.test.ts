import { describe, expect, it } from "vitest";
import {
    captureError,
    readUncachedTextBody,
} from "../src/utils/execute-generation.ts";

// A failed generation's response body can be attacker-sized (community
// endpoints / misbehaving providers). The coordinator executor must never
// buffer more than ERROR_BODY_BYTES of it into the isolate.
describe("captureError", () => {
    it("buffers at most ERROR_BODY_BYTES from a huge failed-run body", async () => {
        const CHUNK = 256 * 1024;
        const chunkCount = 100; // 25 MiB total, far past the 64 KiB cap
        let pulled = 0;
        const huge = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < chunkCount; i += 1) {
                    controller.enqueue(new Uint8Array(CHUNK).fill(65));
                }
                controller.close();
            },
        });
        const counting = new TransformStream<Uint8Array>({
            transform(chunk, controller) {
                pulled += chunk.byteLength;
                controller.enqueue(chunk);
            },
        });
        const response = new Response(huge.pipeThrough(counting), {
            status: 502,
            headers: {
                "content-type": "application/json",
                "retry-after": "5",
            },
        });

        const snapshot = await captureError(response);

        expect(snapshot.httpStatus).toBe(502);
        expect(snapshot.body.byteLength).toBeLessThanOrEqual(64 * 1024);
        // RED at HEAD: arrayBuffer() drains the whole 25 MiB before slicing.
        // GREEN with a bounded reader: stop at the cap and cancel the rest,
        // so at most the cap plus one chunk passes the counter.
        expect(pulled).toBeLessThanOrEqual(64 * 1024 + CHUNK);
    });

    it("keeps the first bytes of a small failed body and filters headers", async () => {
        const body = new TextEncoder().encode('{"error":{"message":"boom"}}');
        const response = new Response(body, {
            status: 429,
            headers: {
                "content-type": "application/json",
                "retry-after": "7",
                "x-moderation-action": "block",
                "x-safety-reason": "policy",
                "set-cookie": "leak=1",
            },
        });

        const snapshot = await captureError(response);

        expect(snapshot.httpStatus).toBe(429);
        expect(snapshot.body).toEqual(body);
        expect(snapshot.headers).toEqual([
            ["content-type", "application/json"],
            ["retry-after", "7"],
            ["x-moderation-action", "block"],
            ["x-safety-reason", "policy"],
        ]);
    });
});

describe("readUncachedTextBody", () => {
    it("returns ordinary bodies as text", async () => {
        const response = new Response("hello world", {
            status: 200,
            headers: { "content-type": "text/plain" },
        });

        await expect(readUncachedTextBody(response)).resolves.toBe(
            "hello world",
        );
    });

    it("fails closed on a body larger than the cap instead of buffering it", async () => {
        const CHUNK = 256 * 1024;
        const chunkCount = 40; // 10 MiB total, past the 8 MiB cap
        let pulled = 0;
        const huge = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < chunkCount; i += 1) {
                    controller.enqueue(new Uint8Array(CHUNK).fill(66));
                }
                controller.close();
            },
        });
        const counting = new TransformStream<Uint8Array>({
            transform(chunk, controller) {
                pulled += chunk.byteLength;
                controller.enqueue(chunk);
            },
        });
        const response = new Response(huge.pipeThrough(counting), {
            status: 200,
            headers: { "content-type": "text/plain" },
        });

        await expect(readUncachedTextBody(response)).rejects.toThrow(
            /exceeded/,
        );
        // readResponseBytes stops reading as soon as the running total
        // crosses the cap; it does not drain the whole stream.
        expect(pulled).toBeLessThanOrEqual(8 * 1024 * 1024 + CHUNK);
    });
});
