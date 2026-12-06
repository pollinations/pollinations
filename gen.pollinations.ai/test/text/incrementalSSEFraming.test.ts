import { describe, expect, it, vi } from "vitest";
import { requireChatStreamUsage } from "../../src/text/chat/usage.js";
import { requireResponsesStreamUsage } from "../../src/text/responses/stream.js";

const encoder = new TextEncoder();
const chatDelta = 'data: {"choices":[{"delta":{"content":"ação 🌼 中文"}}]}\n\n';
const chatEnd =
    'data: {"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\ndata: [DONE]\n\n';
const responsesDelta =
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ação 🌼 中文"}\n\n';
const responsesEnd =
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"test","usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}}\n\n';

function fragmented(input: string, seed: number) {
    const bytes = encoder.encode(input);
    let offset = 0;
    let state = seed >>> 0;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
            if (offset === bytes.length) {
                controller.close();
                return;
            }
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            const next = Math.min(bytes.length, offset + 1 + (state % 29));
            controller.enqueue(bytes.slice(offset, next));
            offset = next;
        },
    });
}

describe.each([
    ["Chat", requireChatStreamUsage, chatDelta, chatEnd],
    [
        "Responses",
        requireResponsesStreamUsage,
        responsesDelta,
        responsesEnd,
    ],
] as const)("%s incremental stream framing", (_name, validate, delta, end) => {
    it.each([1, 17, 24680, 65537])(
        "preserves randomized fragments with seed %i",
        async (seed) => {
            for (const newline of ["\n", "\r\n", "\r"]) {
                const input = (delta.repeat(64) + end).replaceAll(
                    "\n",
                    newline,
                );
                expect(
                    await new Response(
                        validate(fragmented(input, seed)),
                    ).text(),
                ).toBe(input);
            }
        },
    );

    it("preserves a large event arriving in small fragments", async () => {
        const input = delta.replace("ação 🌼 中文", "x".repeat(65536)) + end;
        expect(
            await new Response(validate(fragmented(input, 24680))).text(),
        ).toBe(input);
    });

    it("propagates cancellation to the upstream reader", async () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
                controller.enqueue(encoder.encode(delta));
            },
            cancel,
        });
        const reader = validate(body).getReader();
        expect((await reader.read()).done).toBe(false);
        await reader.cancel("test disconnect");
        reader.releaseLock();
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
    });
});
