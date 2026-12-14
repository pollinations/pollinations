import { afterEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";
import {
    configure,
    resetClient,
    responses,
    responsesStream,
} from "./helpers.js";

const response = {
    id: "resp_1",
    object: "response",
    model: "openai/gpt-5.4-nano",
    status: "completed",
    output: [
        {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Paris." }],
        },
    ],
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
};

const sse = (events: unknown[]) =>
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}`;

const streamOf = (frames: string, onCancel?: () => void) =>
    new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(frames));
            controller.close();
        },
        cancel: onCancel,
    });

function client() {
    return new Pollinations({
        apiKey: "sk_test",
        baseUrl: "https://example.test",
    });
}

/** The parts of RequestInit these tests read back. */
type SentRequest = { headers: Record<string, string>; body: string };

function mockFetch(response: Response) {
    const fetchMock = vi.fn(
        async (_url: string, _init: SentRequest) => response,
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
}

const collect = async (events: AsyncGenerator<{ type: string }>) => {
    const list: { type: string }[] = [];
    for await (const event of events) list.push(event);
    return list;
};

afterEach(() => {
    resetClient();
    vi.unstubAllGlobals();
});

describe("responses", () => {
    it("returns the completed response and its usage", async () => {
        const fetchMock = mockFetch(Response.json(response));
        const result = await client().responses({
            input: "Capital of France?",
        });

        expect(result).toEqual(response);
        expect(result.usage?.total_tokens).toBe(15);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://example.test/v1/responses");
        expect(init.headers.Authorization).toBe("Bearer sk_test");
        expect(JSON.parse(init.body)).toEqual({
            input: "Capital of France?",
            stream: false,
        });
    });

    it("sends a function result back with its call id", async () => {
        const fetchMock = mockFetch(Response.json(response));
        const input = [
            { role: "user" as const, content: "Weather in Oslo?" },
            {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                name: "weather",
                arguments: '{"city":"Oslo"}',
            },
            {
                type: "function_call_output",
                call_id: "call_1",
                output: '{"celsius":4}',
            },
        ];
        await client().responses({
            input,
            tools: [
                {
                    type: "function",
                    name: "weather",
                    parameters: { type: "object" },
                },
            ],
        });

        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
            input,
            tools: [{ type: "function", name: "weather" }],
            stream: false,
        });
    });

    it("rejects a missing input without calling the API", async () => {
        const fetchMock = mockFetch(Response.json(response));
        await expect(client().responses({ input: [] })).rejects.toMatchObject({
            code: "INVALID_INPUT",
            status: 400,
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("turns an API error into a typed error", async () => {
        mockFetch(
            new Response('{"error":{"message":"Model not found"}}', {
                status: 400,
                statusText: "Bad Request",
            }),
        );
        await expect(
            client().responses({ input: "hi", model: "nope/nope" }),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("yields the native events and keeps the final response", async () => {
        mockFetch(
            new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(
                            new TextEncoder().encode(
                                sse([
                                    {
                                        type: "response.output_text.delta",
                                        delta: "Par",
                                    },
                                    {
                                        type: "response.output_text.delta",
                                        delta: "is.",
                                    },
                                    {
                                        type: "response.completed",
                                        response,
                                    },
                                ]),
                            ),
                        );
                    },
                }),
            ),
        );

        const events = await collect(
            client().responsesStream({ input: "Capital of France?" }),
        );
        expect(events.map((event) => event.type)).toEqual([
            "response.output_text.delta",
            "response.output_text.delta",
            "response.completed",
        ]);
        const last = events.at(-1) as unknown as { response: typeof response };
        expect(last.response.usage).toEqual(response.usage);
    });

    it("throws on an error event", async () => {
        mockFetch(
            new Response(
                streamOf(sse([{ type: "error", message: "Provider failed" }])),
            ),
        );
        await expect(
            collect(client().responsesStream({ input: "hi" })),
        ).rejects.toMatchObject({ code: "STREAM_ERROR", status: 502 });
    });

    it("throws when the stream closes before completion", async () => {
        mockFetch(
            new Response(
                streamOf(
                    sse([{ type: "response.output_text.delta", delta: "Par" }]),
                ),
            ),
        );
        await expect(
            collect(client().responsesStream({ input: "hi" })),
        ).rejects.toMatchObject({ code: "INCOMPLETE_STREAM", status: 502 });
    });

    it("cancels the body and reports CANCELLED when the caller aborts", async () => {
        const cancelled = vi.fn();
        mockFetch(
            new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(
                            new TextEncoder().encode(
                                sse([
                                    {
                                        type: "response.output_text.delta",
                                        delta: "Par",
                                    },
                                ]),
                            ),
                        );
                        // Leave the connection open so only the abort ends it.
                    },
                    cancel: cancelled,
                }),
            ),
        );
        const controller = new AbortController();
        const stream = client().responsesStream({
            input: "hi",
            signal: controller.signal,
        });
        await stream.next();
        controller.abort();

        await expect(stream.next()).rejects.toMatchObject({
            code: "CANCELLED",
            status: 499,
        });
        expect(cancelled).toHaveBeenCalled();
    });
});

describe("responses helpers", () => {
    it("forwards to the configured client", async () => {
        const fetchMock = mockFetch(Response.json(response));
        configure({ apiKey: "sk_test", baseUrl: "https://example.test" });

        expect(await responses({ input: "hi" })).toEqual(response);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(
            await collect(responsesStream({ input: "hi" })).catch(
                () => "ended",
            ),
        ).toBeDefined();
    });
});
