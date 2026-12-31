import { describe, expect, it } from "vitest";
import { requireChatStreamUsage } from "../../src/text/chat/usage.js";
import { streamingChatCompletion } from "../../src/text/responses/chatResponse.js";
import { requireResponsesStreamUsage } from "../../src/text/responses/stream.js";

const encoder = new TextEncoder();
const delta = 'data: {"choices":[{"delta":{"content":"🌼"}}]}\n\n';
const chatUsage =
    'data: {"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n';
const costTrailer =
    'data: {"choices":[],"usage":{"cost_usd":"0.00010310","prompt_tokens_details":{"cached_tokens":0}}}\n\n';
const responseDelta =
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"🌼"}\n\n';
const responseUsage =
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"test","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n';

function splitStream(bytes: Uint8Array<ArrayBuffer>, split: number) {
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
            controller.enqueue(bytes.slice(0, split));
            controller.enqueue(bytes.slice(split));
            controller.close();
        },
    });
}

it("keeps a rejected tool's usage when a reset completes a CR-delimited terminal", async () => {
    const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
            controller.enqueue(
                encoder.encode(
                    `data: {"type":"response.output_item.done","item":{"type":"function_call","name":""}}\n\n${responseUsage.replace(/\n/g, "\r")}`,
                ),
            );
        },
        pull(controller) {
            controller.error(new Error("provider reset"));
        },
    });
    const text = await new Response(requireResponsesStreamUsage(source)).text();
    expect(text).toContain('"code":"invalid_output_item"');
    expect(text).toContain('"unbilledUsage":{"input_tokens":1');
    expect(text).not.toContain("response.completed");
});

it.each(["Responses", "Chat"])(
    "sends a clean %s error if the provider resets after a rejected tool",
    async (protocol) => {
        const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
                controller.enqueue(
                    encoder.encode(
                        'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"","call_id":"bad-call","arguments":"{}"}}\n\n',
                    ),
                );
            },
            pull(controller) {
                controller.error(new Error("provider reset"));
            },
        });
        const output =
            protocol === "Responses"
                ? requireResponsesStreamUsage(source)
                : streamingChatCompletion(
                      source,
                      "test",
                      new URL("https://example.test"),
                  ).responseStream;
        const text = await new Response(output).text();
        expect(text).toContain("error");
        expect(text).not.toMatch(/bad-call|unbilledUsage|\[DONE\]/);
    },
);

describe.each([
    ["Chat", requireChatStreamUsage, delta, `${chatUsage}data: [DONE]\n\n`],
    [
        "Chat",
        requireChatStreamUsage,
        delta,
        `${chatUsage}${costTrailer}data: [DONE]\n\n`,
    ],
    ["Responses", requireResponsesStreamUsage, responseDelta, responseUsage],
] as const)("%s stream usage framing", (_name, validate, content, terminal) => {
    it.each(["\n", "\r\n", "\r"])(
        "preserves healthy SSE bytes with %j line endings at every chunk split",
        async (newline) => {
            const input = (content + terminal).replaceAll("\n", newline);
            const bytes = encoder.encode(input);
            for (let split = 1; split < bytes.length; split++) {
                expect(
                    await new Response(
                        validate(splitStream(bytes, split)),
                    ).text(),
                ).toBe(input);
            }
        },
    );

    it.each(["\n", "\r\n", "\r"])(
        "returns a complete error event with %j line endings at every chunk split",
        async (newline) => {
            const invalidTerminal =
                _name === "Chat"
                    ? 'data: {"usage":{"prompt_tokens":1}}\n\ndata: [DONE]\n\n'
                    : 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
            const prefix = content.replaceAll("\n", newline);
            const bytes = encoder.encode(
                prefix + invalidTerminal.replaceAll("\n", newline),
            );
            for (let split = 1; split < bytes.length; split++) {
                const output = await new Response(
                    validate(splitStream(bytes, split)),
                ).text();
                expect(output.startsWith(prefix)).toBe(true);
                const events = output
                    .split(/\r\n|\r|\n/)
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => JSON.parse(line.slice(5)));
                // Chat forwards provisional usage and validates it at DONE;
                // Responses validates its terminal event before forwarding it.
                expect(events).toHaveLength(_name === "Chat" ? 3 : 2);
                const error = events.at(-1);
                expect(error.error?.code ?? error.code).toBe("usage_missing");
                expect(output).not.toContain("[DONE]");
            }
        },
    );

    it("does not splice an error into a truncated terminal JSON event", async () => {
        const bytes = encoder.encode(`${content}data: {"id":"unfinished`);
        const output = await new Response(
            validate(splitStream(bytes, bytes.length - 3)),
        ).text();
        expect(output.startsWith(content)).toBe(true);
        expect(output).not.toContain("unfinished");
        const last = output
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .at(-1);
        const error = JSON.parse(last?.slice(5) ?? "");
        expect(error.error?.code ?? error.code).toBe("usage_missing");
    });

    it("fails a stream whose event outgrows the size cap", async () => {
        const bytes = encoder.encode(`data: ${"a".repeat(4 * 1024 * 1024)}`);
        await expect(
            new Response(validate(splitStream(bytes, bytes.length / 2))).text(),
        ).rejects.toThrow("SSE event is too large");
    });

    it("preserves valid terminal usage closed by EOF", async () => {
        const input = content + terminal.trimEnd();
        const bytes = encoder.encode(input);
        expect(
            await new Response(
                validate(splitStream(bytes, bytes.length - 5)),
            ).text(),
        ).toBe(input);
    });
});

describe("Chat token usage followed by accounting metadata", () => {
    it.each([
        "",
        'data: {"usage":{"prompt_tokens":1}}\n\n',
        `${chatUsage}data: {"usage":{"completion_tokens":-1}}\n\n`,
    ])(
        "does not let a cost-only trailer hide missing or invalid token counts (%j)",
        async (usage) => {
            const bytes = encoder.encode(
                `${delta}${usage}${costTrailer}data: [DONE]\n\n`,
            );
            const output = await new Response(
                requireChatStreamUsage(splitStream(bytes, bytes.length - 5)),
            ).text();
            expect(output).toContain('"code":"usage_missing"');
            expect(output).not.toContain("[DONE]");
        },
    );
});
