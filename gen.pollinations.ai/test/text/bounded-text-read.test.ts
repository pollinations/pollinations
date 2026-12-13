import { describe, expect, it } from "vitest";
import { readBoundedText } from "../../src/text/boundedTextRead.js";

describe("readBoundedText", () => {
    it("truncates oversized error bodies and cancels the upstream stream", async () => {
        const encoder = new TextEncoder();
        let pulls = 0;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulls++;
                controller.enqueue(encoder.encode("e".repeat(64)));
            },
            cancel() {
                cancelled = true;
            },
        });
        const response = new Response(body, { status: 500 });
        const text = await readBoundedText(response, 100, { truncate: true });

        expect(text.length).toBe(100);
        expect(cancelled).toBe(true);
        expect(pulls).toBeLessThanOrEqual(3);
    });

    it("rejects oversized 2xx bodies with status 502 and cancels the stream", async () => {
        const encoder = new TextEncoder();
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(encoder.encode("a".repeat(64)));
            },
            cancel() {
                cancelled = true;
            },
        });
        const response = new Response(body, { status: 200 });

        await expect(readBoundedText(response, 100)).rejects.toMatchObject({
            status: 502,
        });
        expect(cancelled).toBe(true);
    });

    it("returns full text when payload is within the byte limit", async () => {
        const response = new Response('{"ok":true}', { status: 200 });
        const text = await readBoundedText(response, 1024);
        expect(text).toBe('{"ok":true}');
    });
});
