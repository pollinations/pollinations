import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";
import { PollinationsError } from "./types.js";

const encoder = new TextEncoder();

/** A Response good enough for the client's non-streaming paths. */
function jsonResponse(
    body: unknown,
    init: { ok?: boolean; status?: number } = {},
) {
    const { ok = true, status = 200 } = init;
    return {
        ok,
        status,
        headers: { get: () => "application/json" },
        json: async () => body,
        text: async () => JSON.stringify(body),
    } as unknown as Response;
}

/** A Response whose SSE body ends after the chunks (an interrupted stream). */
function streamResponse(chunks: string[]) {
    const queue = chunks.map((chunk) => encoder.encode(chunk));
    let i = 0;
    return {
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        body: {
            getReader: () => ({
                read: async () =>
                    i < queue.length
                        ? { done: false, value: queue[i++] }
                        : { done: true, value: undefined },
                cancel: async () => {},
                releaseLock: () => {},
            }),
        },
    } as unknown as Response;
}

/** A Response whose SSE body stays open until the reader is cancelled. */
function openStreamResponse(chunks: string[]) {
    const queue = chunks.map((chunk) => encoder.encode(chunk));
    let pending:
        | ((result: { done: boolean; value?: Uint8Array }) => void)
        | null = null;
    return {
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        body: {
            getReader: () => ({
                read: () => {
                    const next = queue.shift();
                    if (next)
                        return Promise.resolve({ done: false, value: next });
                    return new Promise<{ done: boolean; value?: Uint8Array }>(
                        (resolve) => {
                            pending = resolve;
                        },
                    );
                },
                cancel: async () => {
                    pending?.({ done: true });
                    pending = null;
                },
                releaseLock: () => {},
            }),
        },
    } as unknown as Response;
}

const sse = (type: string, payload: Record<string, unknown> = {}) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

function newClient() {
    return new Pollinations({
        apiKey: "sk_test",
        baseUrl: "https://example.test",
    });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("responses", () => {
    it("returns the finished response with its usage", async () => {
        const response = {
            id: "resp_1",
            status: "completed",
            model: "gpt-5.4-nano",
            output: [
                {
                    type: "message",
                    content: [{ type: "output_text", text: "Hi there" }],
                },
            ],
            usage: { input_tokens: 13, output_tokens: 6, total_tokens: 19 },
        };
        fetchMock.mockResolvedValue(jsonResponse(response));

        const result = await newClient().responses({
            model: "openai",
            input: "Say hi",
        });

        expect(result).toEqual(response);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe("https://example.test/v1/responses");
        expect(init.method).toBe("POST");
        expect(initialBody(init)).toEqual({
            model: "openai",
            input: "Say hi",
            stream: false,
        });
    });

    it("forwards native input items and tools for a tool round-trip", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ id: "resp_2", status: "completed" }),
        );
        const tools = [
            {
                type: "function",
                name: "get_weather",
                parameters: { type: "object", properties: {} },
            },
        ];
        const input = [
            { type: "message", role: "user", content: "Weather in Paris?" },
            {
                type: "function_call",
                call_id: "call_1",
                name: "get_weather",
                arguments: '{"city":"Paris"}',
            },
            {
                type: "function_call_output",
                call_id: "call_1",
                output: '{"temp_c":14}',
            },
        ];

        await newClient().responses({ model: "openai", input, tools });

        expect(initialBody(fetchMock.mock.calls[0][1])).toEqual({
            model: "openai",
            input,
            tools,
            stream: false,
        });
    });

    it("yields the native stream events and keeps the completed response", async () => {
        const completed = {
            id: "resp_3",
            status: "completed",
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        };
        fetchMock.mockResolvedValue(
            streamResponse([
                sse("response.created", { response: { id: "resp_3" } }),
                sse("response.output_text.delta", { delta: "Hel" }),
                sse("response.output_text.delta", { delta: "lo" }),
                sse("response.completed", { response: completed }),
            ]),
        );

        const seen: Array<{ type?: string; delta?: unknown }> = [];
        for await (const event of newClient().responsesStream({
            model: "openai",
            input: "Say hi",
        })) {
            seen.push(event);
        }

        expect(seen.map((event) => event.type)).toEqual([
            "response.created",
            "response.output_text.delta",
            "response.output_text.delta",
            "response.completed",
        ]);
        expect(seen[1].delta).toBe("Hel");
        const last = seen.at(-1) as { response?: { usage?: unknown } };
        expect(last.response?.usage).toEqual(completed.usage);
        expect(initialBody(fetchMock.mock.calls[0][1])).toEqual({
            model: "openai",
            input: "Say hi",
            stream: true,
        });
    });

    it("rejects a stream that closes before completion", async () => {
        fetchMock.mockResolvedValue(
            streamResponse([
                sse("response.created", { response: { id: "resp_4" } }),
                sse("response.output_text.delta", { delta: "Hel" }),
            ]),
        );

        const stream = newClient().responsesStream({
            model: "openai",
            input: "Say hi",
        });

        await expect(consume(stream)).rejects.toMatchObject({
            code: "INCOMPLETE_STREAM",
            status: 502,
        });
    });

    it("cancels the stream when the caller aborts", async () => {
        const controller = new AbortController();
        fetchMock.mockResolvedValue(
            openStreamResponse([
                sse("response.created", { response: { id: "resp_5" } }),
            ]),
        );

        const stream = newClient().responsesStream({
            model: "openai",
            input: "Say hi",
            signal: controller.signal,
        });

        const first = await stream.next();
        expect((first.value as { type?: string }).type).toBe(
            "response.created",
        );

        const pending = stream.next();
        controller.abort();

        await expect(pending).rejects.toMatchObject({
            code: "CANCELLED",
            status: 499,
        });
    });

    it("surfaces API errors", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse(
                {
                    error: {
                        message: "A valid API key is required",
                        code: "UNAUTHORIZED",
                    },
                },
                { ok: false, status: 401 },
            ),
        );

        await expect(
            newClient().responses({ model: "openai", input: "Say hi" }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });
    });

    it("rejects an empty input without a request", async () => {
        await expect(
            newClient().responses({ model: "openai", input: "   " }),
        ).rejects.toBeInstanceOf(PollinationsError);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

function initialBody(init: RequestInit): Record<string, unknown> {
    return JSON.parse(String(init.body));
}

async function consume(stream: AsyncGenerator<unknown>): Promise<void> {
    for await (const _ of stream) {
        // drain
    }
}
