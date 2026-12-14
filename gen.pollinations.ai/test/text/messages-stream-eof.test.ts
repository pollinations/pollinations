import { describe, expect, it } from "vitest";
import { chatToMessagesStream } from "@/text/messages/stream.ts";

const model = "openai/gpt-5.4-nano";
const encoder = new TextEncoder();

const usage = {
    prompt_tokens: 120,
    completion_tokens: 30,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
};

type Event = { type: string; [key: string]: unknown };

function sseChunks(...frames: string[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            for (const frame of frames)
                controller.enqueue(encoder.encode(frame));
            controller.close();
        },
    });
}

async function events(stream: ReadableStream<Uint8Array>): Promise<Event[]> {
    const text = await new Response(chatToMessagesStream(stream, model)).text();
    return text
        .split("\n\n")
        .filter((frame) => frame.trim())
        .map((frame) => {
            const [eventLine, dataLine] = frame.split("\n");
            const event = JSON.parse(dataLine.slice("data: ".length));
            expect(eventLine).toBe(`event: ${event.type}`);
            return event;
        });
}

describe("chatToMessagesStream EOF flush", () => {
    it("dispatches a terminal event the provider left without its blank-line separator", async () => {
        // Upstream closed right after `data: [DONE]` — no trailing separator,
        // so both the usage frame and the [DONE] line are still buffered.
        const stream = sseChunks(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage })}\n\ndata: [DONE]`,
        );
        const types = (await events(stream)).map((event) => event.type);
        expect(types).toContain("message_stop");
        expect(types).toContain("message_delta");
        expect(types).not.toContain("error");
    });

    it("keeps the error path for a stream that truly ends mid-generation", async () => {
        const stream = sseChunks(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: null }] })}\n\n`,
        );
        const types = (await events(stream)).map((event) => event.type);
        expect(types).toContain("error");
        expect(types).not.toContain("message_stop");
    });

    it("does not double-fire on a properly terminated stream", async () => {
        const stream = sseChunks(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage })}\n\n`,
            "data: [DONE]\n\n",
        );
        const list = await events(stream);
        const stops = list.filter((event) => event.type === "message_stop");
        expect(stops).toHaveLength(1);
        expect(list.map((event) => event.type)).not.toContain("error");
    });
});
