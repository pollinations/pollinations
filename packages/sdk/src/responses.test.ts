import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";
import type { ResponsesInputItem } from "./index.js";

const fetchMock = vi.fn();
const client = () => new Pollinations({ apiKey: "sk_test" });
const bodyOf = (call: unknown[]) =>
    JSON.parse((call[1] as RequestInit).body as string);

const message = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Hi", annotations: [] }],
};
const result = {
    id: "resp_1",
    object: "response",
    model: "test",
    status: "completed",
    output: [message],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
};
const created = { type: "response.created", response: result };
const delta = {
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta: "Hi",
};
const completed = { type: "response.completed", response: result };

const sse = (...events: object[]) =>
    new Response(
        `${events
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join("")}data: [DONE]\n\n`,
    );

async function collect(options = {}) {
    const events: unknown[] = [];
    let error: unknown;
    try {
        for await (const event of client().responsesStream({
            input: "hello",
            ...options,
        }))
            events.push(event);
    } catch (err) {
        error = err;
    }
    return { events, error };
}

beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
});

describe("responses()", () => {
    it("maps options to the API fields and returns the native response", async () => {
        fetchMock.mockResolvedValue(Response.json(result));

        await expect(
            client().responses({
                model: "test",
                input: "hello",
                instructions: "be brief",
                toolChoice: "auto",
                parallelToolCalls: false,
                maxOutputTokens: 50,
                topP: 0.5,
                safe: true,
            }),
        ).resolves.toEqual(result);
        expect(fetchMock.mock.calls[0][0]).toBe(
            "https://gen.pollinations.ai/v1/responses",
        );
        expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
            model: "test",
            input: "hello",
            instructions: "be brief",
            tool_choice: "auto",
            parallel_tool_calls: false,
            max_output_tokens: 50,
            top_p: 0.5,
            safe: true,
            stream: false,
        });
    });

    it("sends a function result back with its call ID", async () => {
        const call = {
            type: "function_call" as const,
            id: "fc_1",
            call_id: "call_1",
            name: "get_weather",
            arguments: '{"city":"Paris"}',
        };
        fetchMock
            .mockResolvedValueOnce(Response.json({ ...result, output: [call] }))
            .mockResolvedValueOnce(Response.json(result));
        const input: ResponsesInputItem[] = [
            { role: "user", content: "Weather in Paris?" },
        ];

        const first = await client().responses({ input });
        input.push(...first.output);
        for (const item of first.output)
            if (item.type === "function_call")
                input.push({
                    type: "function_call_output",
                    call_id: item.call_id,
                    output: "21C",
                });
        await client().responses({ input });

        expect(bodyOf(fetchMock.mock.calls[1]).input).toEqual([
            { role: "user", content: "Weather in Paris?" },
            call,
            { type: "function_call_output", call_id: "call_1", output: "21C" },
        ]);
    });

    it("throws when the response failed", async () => {
        fetchMock.mockResolvedValue(
            Response.json({
                ...result,
                status: "failed",
                error: { code: "server_error", message: "Upstream broke" },
            }),
        );

        await expect(
            client().responses({ input: "hello" }),
        ).rejects.toMatchObject({
            name: "PollinationsError",
            code: "server_error",
            message: "Upstream broke",
        });
    });
});

describe("responsesStream()", () => {
    it("yields native events up to the final response and its usage", async () => {
        fetchMock.mockResolvedValue(sse(created, delta, completed));

        const { events, error } = await collect();

        expect(error).toBeUndefined();
        expect(events).toEqual([created, delta, completed]);
        expect(bodyOf(fetchMock.mock.calls[0])).toEqual({
            input: "hello",
            stream: true,
        });
    });

    it("ends normally on an incomplete response", async () => {
        const incomplete = {
            type: "response.incomplete",
            response: {
                ...result,
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
            },
        };
        fetchMock.mockResolvedValue(sse(delta, incomplete));

        const { events, error } = await collect();

        expect(error).toBeUndefined();
        expect(events).toEqual([delta, incomplete]);
    });

    it("yields the failed response, then throws its error once", async () => {
        const failure = { code: "upstream_error", message: "Provider failed" };
        const failed = {
            type: "response.failed",
            response: { ...result, status: "failed", error: failure },
        };
        fetchMock.mockResolvedValue(
            sse(delta, { type: "error", ...failure }, failed),
        );

        const { events, error } = await collect();

        expect(events).toEqual([delta, { type: "error", ...failure }, failed]);
        expect(error).toMatchObject({ name: "PollinationsError", ...failure });
    });

    it("reads an error the provider nests", async () => {
        const error = { code: "context_length_exceeded", message: "too long" };
        fetchMock.mockResolvedValue(sse({ type: "error", error }));

        expect((await collect()).error).toMatchObject(error);
    });

    it.each([
        ["closes", new Response(`data: ${JSON.stringify(delta)}\n\n`)],
        ["sends [DONE]", sse(delta)],
    ])(
        "throws when the stream %s before the final response",
        async (_, response) => {
            fetchMock.mockResolvedValue(response);

            const { events, error } = await collect();

            expect(events).toEqual([delta]);
            expect(error).toMatchObject({
                code: "INCOMPLETE_STREAM",
                status: 502,
            });
        },
    );

    it("throws a typed error for HTTP errors and malformed events", async () => {
        fetchMock.mockResolvedValueOnce(
            Response.json({ error: { message: "No key" } }, { status: 401 }),
        );
        expect((await collect()).error).toMatchObject({ status: 401 });

        fetchMock.mockResolvedValueOnce(new Response("data: {oops\n\n"));
        expect((await collect()).error).toMatchObject({
            code: "MALFORMED_STREAM",
        });
    });

    it("cancels the request and the body through the caller's signal", async () => {
        const cancel = vi.fn();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        `data: ${JSON.stringify(delta)}\n\n`,
                    ),
                );
            },
            cancel,
        });
        fetchMock.mockResolvedValue(new Response(body));
        const controller = new AbortController();

        const stream = client().responsesStream({
            input: "hello",
            signal: controller.signal,
        });
        await expect(stream.next()).resolves.toMatchObject({ value: delta });
        controller.abort();

        await expect(stream.next()).rejects.toMatchObject({
            code: "CANCELLED",
            status: 499,
        });
        expect(cancel).toHaveBeenCalledOnce();
        expect(body.locked).toBe(false);
    });
});

it.each([null, 42, [], {}, { type: 123 }])(
    "rejects invalid Responses SSE envelope %j before yielding it",
    async (value) => {
        fetchMock.mockResolvedValue(
            new Response(`data: ${JSON.stringify(value)}\n\n`),
        );
        const { events, error } = await collect();
        expect(events).toEqual([]);
        expect(error).toMatchObject({
            name: "PollinationsError",
            code: "MALFORMED_STREAM",
            status: 502,
        });
    },
);

it.each([64, 61])(
    "warns on an empty incomplete response with %i reasoning tokens in JSON and SSE without hiding output",
    async (reasoningTokens) => {
        const onWarning = vi.fn();
        const sdk = new Pollinations({ apiKey: "sk_test", onWarning });
        const options = {
            model: "openai/gpt-5-nano",
            input: "test",
            maxOutputTokens: 64,
        };
        const exhausted = {
            ...result,
            model: "openai/gpt-5-nano",
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [{ type: "reasoning" }],
            usage: {
                input_tokens: 2,
                output_tokens: 64,
                total_tokens: 66,
                output_tokens_details: { reasoning_tokens: reasoningTokens },
            },
        };
        const event = { type: "response.incomplete", response: exhausted };
        fetchMock
            .mockResolvedValueOnce(Response.json(exhausted))
            .mockResolvedValueOnce(sse(event))
            .mockResolvedValueOnce(
                Response.json({ ...exhausted, output: [message] }),
            );
        expect(await sdk.responses(options)).toEqual(exhausted);
        const received = [];
        for await (const packet of sdk.responsesStream(options))
            received.push(packet);
        expect(received).toEqual([event]);
        await sdk.responses(options);
        fetchMock.mockResolvedValueOnce(
            sse(
                {
                    type: "response.output_item.added",
                    output_index: 0,
                    item: message,
                },
                event,
            ),
        );
        for await (const packet of sdk.responsesStream(options))
            received.push(packet);
        expect(onWarning).toHaveBeenCalledTimes(2);
        expect(onWarning).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'reasoning: { effort: "none" }',
                ),
            }),
        );
        expect(onWarning).toHaveBeenCalledWith({
            code: "reasoning_exhausted",
            message: expect.stringContaining("maxOutputTokens"),
            reasoningTokens,
        });
    },
);
