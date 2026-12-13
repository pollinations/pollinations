import { describe, expect, it } from "vitest";
import { validatedSSEStream } from "../../src/text/validatedSSEStream.js";

describe("validatedSSEStream maxEventChars cap", () => {
    it("aborts with an error event when an incomplete SSE event exceeds the buffer cap", async () => {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const chunks = [
            encoder.encode("data: " + "a".repeat(80)),
            encoder.encode("b".repeat(80)),
        ];
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
                for (const c of chunks) controller.enqueue(c);
                controller.close();
            },
        });

        let sawError: unknown;
        const stream = validatedSSEStream(
            body,
            { feed() {}, finish() {} },
            (err) => {
                sawError = err;
                return encoder.encode("event: error\ndata: overflow\n\n");
            },
            100,
        );

        const reader = stream.getReader();
        let output = "";
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            output += decoder.decode(value, { stream: true });
        }

        expect(sawError).toBeInstanceOf(Error);
        expect((sawError as Error).message).toContain("maximum buffer size");
        expect(output).toContain("event: error");
    });

    it("forwards valid SSE events that stay within the buffer cap", async () => {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
                controller.enqueue(
                    encoder.encode("data: hello\n\ndata: world\n\n"),
                );
                controller.close();
            },
        });

        let fed = 0;
        let finished = false;
        const stream = validatedSSEStream(
            body,
            {
                feed() {
                    fed++;
                },
                finish() {
                    finished = true;
                },
            },
            () => encoder.encode("event: error\n\n"),
            100,
        );

        const reader = stream.getReader();
        let output = "";
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            output += decoder.decode(value, { stream: true });
        }

        expect(output).toBe("data: hello\n\ndata: world\n\n");
        expect(fed).toBeGreaterThanOrEqual(2);
        expect(finished).toBe(true);
    });
});
