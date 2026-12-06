import { describe, expect, it, vi } from "vitest";
import { readLargeChatBody } from "../src/middleware/large-chat-body.ts";

describe("large chat input stream cleanup", () => {
    it("cancels unread input on invalid JSON without masking the error", async () => {
        const cancel = vi.fn(() =>
            Promise.reject(new Error("cancel failed")),
        );
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("!"));
            },
            cancel,
        });
        await expect(readLargeChatBody(body, vi.fn())).rejects.toThrow(
            "Invalid JSON body",
        );
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
    });

    it("cancels unread input when offloading fails", async () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        '{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AQID"}}]}',
                    ),
                );
            },
            cancel,
        });
        const failure = new Error("synthetic upload failure");
        await expect(
            readLargeChatBody(body, async () => {
                throw failure;
            }),
        ).rejects.toBe(failure);
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
    });

    it("does not cancel a successfully consumed input", async () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode('{"messages":[]}'),
                );
                controller.close();
            },
            cancel,
        });
        expect(await readLargeChatBody(body, vi.fn())).toBe(
            '{"messages":[]}',
        );
        expect(cancel).not.toHaveBeenCalled();
        expect(body.locked).toBe(false);
    });
});
