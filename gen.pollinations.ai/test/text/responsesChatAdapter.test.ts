import { openaiUsageToUsage } from "@shared/registry/usage-headers.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireChatStreamUsage } from "../../src/text/chat/usage.js";
import { callChatViaResponses } from "../../src/text/responses/chatClient.js";
import { chatToResponsesRequest } from "../../src/text/responses/chatRequest.js";
import { responsesToChatStream } from "../../src/text/responses/chatResponse.js";
import type {
    ChatCompletion,
    ChatMessage,
    TransformOptions,
} from "../../src/text/types.js";

const ENDPOINT = "https://provider.test/v1/responses";
const modelConfig = {
    authKey: "test-key",
    responsesEndpoint: ENDPOINT,
};

afterEach(() => {
    vi.restoreAllMocks();
});

function usage() {
    return {
        input_tokens: 10,
        input_tokens_details: {
            cached_tokens: 4,
            cache_write_tokens: 2,
        },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 3 },
        total_tokens: 15,
    };
}

function mockStream(events: string[]) {
    const encoder = new TextEncoder();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
            new ReadableStream<Uint8Array>({
                start(controller) {
                    for (const event of events) {
                        controller.enqueue(encoder.encode(event));
                    }
                    controller.close();
                },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
}

async function streamEvents(completion: ChatCompletion) {
    const value = await new Response(completion.responseStream).text();
    return value
        .split("\n\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => {
            const data = line.slice(6);
            try {
                return JSON.parse(data);
            } catch {
                return data;
            }
        });
}

describe("Chat Completions over Responses", () => {
    it("maps OpenAI and legacy cache breakpoints without forcing explicit mode", () => {
        const request = chatToResponsesRequest(
            [
                {
                    role: "system",
                    content: "Static agent instructions",
                    prompt_cache_breakpoint: { mode: "explicit" },
                },
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "Stable context",
                            prompt_cache_breakpoint: { mode: "explicit" },
                        },
                        {
                            type: "text",
                            text: "Legacy stable context",
                            cache_control: { type: "ephemeral" },
                        },
                        { type: "text", text: "Dynamic question" },
                    ],
                },
            ],
            { model: "provider-model" },
        );
        expect(request.prompt_cache_options).toBeUndefined();
        expect(request).toMatchObject({
            input: [
                {
                    role: "system",
                    content: [
                        {
                            type: "input_text",
                            text: "Static agent instructions",
                            prompt_cache_breakpoint: { mode: "explicit" },
                        },
                    ],
                },
                {
                    role: "user",
                    content: [
                        {
                            type: "input_text",
                            text: "Stable context",
                            prompt_cache_breakpoint: { mode: "explicit" },
                        },
                        {
                            type: "input_text",
                            text: "Legacy stable context",
                            prompt_cache_breakpoint: { mode: "explicit" },
                        },
                        { type: "input_text", text: "Dynamic question" },
                    ],
                },
            ],
        });
    });

    it("preserves cache breakpoints on tool outputs without forcing explicit mode", () => {
        const request = chatToResponsesRequest(
            [
                {
                    role: "tool",
                    tool_call_id: "call_1",
                    content: "Stable tool result",
                    cache_control: { type: "ephemeral" },
                },
                {
                    role: "tool",
                    tool_call_id: "call_2",
                    content: [
                        {
                            type: "text",
                            text: "Shared prefix",
                            cache_control: { type: "ephemeral" },
                        },
                        { type: "text", text: "Changing tail" },
                    ],
                },
                {
                    role: "tool",
                    tool_call_id: "call_3",
                    content: "",
                    prompt_cache_breakpoint: { mode: "explicit" },
                },
                { role: "tool", tool_call_id: "call_4", content: "Unmarked" },
                { role: "tool", tool_call_id: "call_5", content: null },
            ],
            { model: "provider-model" },
        );
        expect(request.prompt_cache_options).toBeUndefined();
        expect(request.input).toEqual([
            {
                type: "function_call_output",
                call_id: "call_1",
                output: [
                    {
                        type: "input_text",
                        text: "Stable tool result",
                        prompt_cache_breakpoint: { mode: "explicit" },
                    },
                ],
            },
            {
                type: "function_call_output",
                call_id: "call_2",
                output: [
                    {
                        type: "input_text",
                        text: "Shared prefix",
                        prompt_cache_breakpoint: { mode: "explicit" },
                    },
                    { type: "input_text", text: "Changing tail" },
                ],
            },
            {
                type: "function_call_output",
                call_id: "call_3",
                output: [
                    {
                        type: "input_text",
                        text: "",
                        prompt_cache_breakpoint: { mode: "explicit" },
                    },
                ],
            },
            {
                type: "function_call_output",
                call_id: "call_4",
                output: "Unmarked",
            },
            {
                type: "function_call_output",
                call_id: "call_5",
                output: "",
            },
        ]);
        expect(() =>
            chatToResponsesRequest(
                [
                    {
                        role: "tool",
                        tool_call_id: "call_bad",
                        content: "bad",
                        cache_control: { type: "invalid" },
                    } as ChatMessage,
                ],
                { model: "provider-model" },
            ),
        ).toThrow('cache_control must be { "type": "ephemeral" }');
    });

    it("maps stateless messages, tools, structured output, and parameters", async () => {
        let body: Record<string, unknown> | undefined;
        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (input, init) => {
                expect(String(input)).toBe(ENDPOINT);
                expect(new Headers(init?.headers).get("authorization")).toBe(
                    "Bearer test-key",
                );
                body = JSON.parse(String(init?.body));
                return Response.json({
                    id: "resp_1",
                    object: "response",
                    created_at: 123,
                    model: "provider-model",
                    status: "completed",
                    output: [
                        {
                            type: "message",
                            content: [{ type: "output_text", text: "Sunny." }],
                        },
                    ],
                    usage: usage(),
                });
            },
        );

        const messages: ChatMessage[] = [
            { role: "system", content: "Be concise." },
            {
                role: "user",
                content: [
                    { type: "text", text: "Weather?" },
                    {
                        type: "image_url",
                        image_url: {
                            url: "data:image/png;base64,AA==",
                            detail: "low",
                        },
                    },
                ],
            },
            {
                role: "assistant",
                content: "Checking.",
                tool_calls: [
                    {
                        id: "call_1",
                        type: "function",
                        function: {
                            name: "weather",
                            arguments: '{"city":"Paris"}',
                        },
                    },
                ],
            },
            { role: "tool", tool_call_id: "call_1", content: "sunny" },
        ];
        const completion = await callChatViaResponses(messages, {
            model: "provider-model",
            metadata: { model: "inner-model", custom_key: "unchanged" },
            modelConfig,
            reasoning_effort: "high",
            max_completion_tokens: 128,
            temperature: 0.5,
            parallel_tool_calls: false,
            user: "caller-id",
            prompt_cache_key: "weather-cache",
            prompt_cache_options: { mode: "implicit", ttl: "30m" },
            prompt_cache_retention: "24h",
            tools: [
                {
                    type: "function",
                    function: {
                        name: "weather",
                        description: "Get weather",
                        parameters: { type: "object" },
                        strict: true,
                    },
                },
            ],
            tool_choice: {
                type: "function",
                function: { name: "weather" },
            },
            response_format: {
                type: "json_schema",
                json_schema: {
                    name: "answer",
                    description: "The answer",
                    strict: true,
                    schema: { type: "object" },
                },
            },
        });

        expect(body).toMatchObject({
            model: "provider-model",
            metadata: { model: "inner-model", custom_key: "unchanged" },
            store: false,
            reasoning: { effort: "high", summary: "auto" },
            max_output_tokens: 128,
            temperature: 0.5,
            parallel_tool_calls: false,
            safety_identifier: "caller-id",
            prompt_cache_key: "weather-cache",
            prompt_cache_options: { mode: "implicit", ttl: "30m" },
            prompt_cache_retention: "24h",
            tools: [
                {
                    type: "function",
                    name: "weather",
                    description: "Get weather",
                    parameters: { type: "object" },
                    strict: true,
                },
            ],
            tool_choice: { type: "function", name: "weather" },
            text: {
                format: {
                    type: "json_schema",
                    name: "answer",
                    description: "The answer",
                    strict: true,
                    schema: { type: "object" },
                },
            },
            input: [
                {
                    role: "system",
                    content: [{ type: "input_text", text: "Be concise." }],
                },
                {
                    role: "user",
                    content: [
                        { type: "input_text", text: "Weather?" },
                        {
                            type: "input_image",
                            image_url: "data:image/png;base64,AA==",
                            detail: "low",
                        },
                    ],
                },
                {
                    role: "assistant",
                    content: [{ type: "output_text", text: "Checking." }],
                },
                {
                    type: "function_call",
                    call_id: "call_1",
                    name: "weather",
                    arguments: '{"city":"Paris"}',
                },
                {
                    type: "function_call_output",
                    call_id: "call_1",
                    output: "sunny",
                },
            ],
        });
        expect(completion).toMatchObject({
            id: "resp_1",
            object: "chat.completion",
            created: 123,
            model: "provider-model",
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "Sunny." },
                    finish_reason: "stop",
                },
            ],
            usage: {
                prompt_tokens: 10,
                prompt_tokens_details: {
                    cached_tokens: 4,
                    cache_write_tokens: 2,
                },
                completion_tokens: 5,
                completion_tokens_details: { reasoning_tokens: 3 },
                total_tokens: 15,
            },
        });
    });

    it("maps reasoning, refusal, function calls, and incomplete reasons", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                id: "resp_tool",
                object: "response",
                model: "provider-model",
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                output: [
                    {
                        type: "reasoning",
                        summary: [{ text: "Checked." }],
                    },
                    {
                        type: "message",
                        content: [{ type: "refusal", refusal: "No." }],
                    },
                    {
                        type: "function_call",
                        call_id: "call_9",
                        name: "weather",
                        arguments: "{}",
                    },
                ],
                usage: usage(),
            }),
        );

        const completion = await callChatViaResponses(
            [{ role: "user", content: "Weather?" }],
            { model: "provider-model", modelConfig },
        );
        expect(completion.choices?.[0]).toMatchObject({
            finish_reason: "length",
            message: {
                content: null,
                refusal: "No.",
                reasoning_content: "Checked.",
                tool_calls: [
                    {
                        id: "call_9",
                        function: { name: "weather", arguments: "{}" },
                    },
                ],
            },
        });
    });

    it("replays assistant refusals and accepts the explicit text format", async () => {
        let body: Record<string, unknown> | undefined;
        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (_input, init) => {
                body = JSON.parse(String(init?.body));
                return Response.json({
                    id: "resp_after_refusal",
                    object: "response",
                    model: "provider-model",
                    status: "completed",
                    output: [],
                    usage: usage(),
                });
            },
        );

        await callChatViaResponses(
            [
                { role: "assistant", content: null, refusal: "No." },
                { role: "user", content: "Try another way." },
            ],
            {
                model: "provider-model",
                modelConfig,
                response_format: { type: "text" },
            },
        );

        expect(body).toMatchObject({
            text: { format: { type: "text" } },
            input: [
                {
                    role: "assistant",
                    content: [{ type: "refusal", refusal: "No." }],
                },
                {
                    role: "user",
                    content: [{ type: "input_text", text: "Try another way." }],
                },
            ],
        });
    });

    it("rejects malformed upstream function calls", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                id: "resp_bad_tool",
                object: "response",
                model: "provider-model",
                status: "completed",
                output: [{ type: "function_call", id: "item_only" }],
                usage: usage(),
            }),
        );

        await expect(
            callChatViaResponses([{ role: "user", content: "Call it" }], {
                model: "provider-model",
                modelConfig,
            }),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("keeps an announced refusal terminal when a reset cuts off the success receipt", async () => {
        const events = [
            'data: {"type":"response.content_part.added","part":{"type":"refusal"}}\n\n',
            `data: ${JSON.stringify({
                type: "response.completed",
                response: { status: "completed", output: [], usage: usage() },
            })}\n`,
        ];
        const source = new ReadableStream<Uint8Array>({
            pull(controller) {
                const event = events.shift();
                if (event) controller.enqueue(new TextEncoder().encode(event));
                else controller.error(new Error("Network connection lost."));
            },
        });
        await expect(
            callChatViaResponses(
                [{ role: "user", content: "Try it" }],
                { model: "provider-model", modelConfig, stream: true },
                async () =>
                    new Response(source, {
                        headers: { "Content-Type": "text/event-stream" },
                    }),
            ),
        ).rejects.toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
        });
    });

    it("retains usage privately when a terminal tool call invalidates the stream", async () => {
        mockStream([
            `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                    status: "completed",
                    usage: usage(),
                    output: [
                        {
                            type: "function_call",
                            call_id: "call_1",
                            name: "",
                            arguments: "{}",
                        },
                    ],
                },
            })}\n\n`,
        ]);
        const error = await callChatViaResponses(
            [{ role: "user", content: "Call it" }],
            { model: "provider-model", modelConfig, stream: true },
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            unbilledUsage: { prompt_tokens: 10, completion_tokens: 5 },
        });
        expect(
            JSON.stringify([error.details, error.responseBody]),
        ).not.toContain("tokens");
    });

    it("fails a stream when a completed function call is malformed", async () => {
        mockStream([
            'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"weather"}}\n\n',
            'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"weather"}}\n\n',
            `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                    status: "completed",
                    output: [],
                    usage: usage(),
                },
            })}\n\n`,
        ]);

        await expect(
            callChatViaResponses([{ role: "user", content: "Call it" }], {
                model: "provider-model",
                modelConfig,
                stream: true,
            }),
        ).rejects.toMatchObject({
            status: 502,
            message: "Responses provider returned a malformed function call",
        });
    });

    it("streams text and reasoning before releasing pending client tools at completion", async () => {
        mockStream([
            'data: {"type":"response.created","response":{"id":"resp_stream","created_at":123,"model":"provider-model"}}\n\n',
            'data: {"type":"response.reasoning_summary_text.delta","delta":"Think"}\n\n',
            'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"weather"}}\n\n',
            'data: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"city\\":\\"Paris\\"}"}\n\n',
            'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n',
            `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                    status: "completed",
                    output: [
                        {
                            type: "function_call",
                            id: "fc_1",
                            call_id: "call_1",
                            name: "weather",
                            arguments: '{"city":"Paris"}',
                        },
                    ],
                    usage: usage(),
                },
            })}\n\n`,
        ]);

        const completion = await callChatViaResponses(
            [{ role: "user", content: "Hi" }],
            { model: "provider-model", modelConfig, stream: true },
        );
        const events = await streamEvents(completion);

        expect(events[0]).toMatchObject({
            id: "resp_stream",
            choices: [{ delta: { role: "assistant" } }],
        });
        expect(events[1].choices[0].delta).toEqual({
            reasoning_content: "Think",
        });
        expect(events[2].choices[0].delta).toEqual({ content: "Hello" });
        expect(events[3].choices[0].delta.tool_calls[0]).toMatchObject({
            index: 0,
            id: "call_1",
            function: { name: "weather", arguments: '{"city":"Paris"}' },
        });
        expect(events[4].choices[0].finish_reason).toBe("tool_calls");
        expect(events[5]).toMatchObject({
            choices: [],
            usage: {
                prompt_tokens: 10,
                prompt_tokens_details: { cache_write_tokens: 2 },
                completion_tokens: 5,
            },
        });
        expect(events[6]).toBe("[DONE]");
    });

    const hostedCall = {
        type: "function_call",
        id: "fc_hosted",
        call_id: "call_hosted",
        name: "mcp__pollinations__generateImage",
        arguments: '{"prompt":"cat"}',
        status: "completed",
    };
    const hostedResult = {
        type: "function_call_output",
        id: "fco_hosted",
        call_id: "call_hosted",
        status: "completed",
        output: JSON.stringify({
            content: [
                {
                    type: "resource_link",
                    uri: "https://example.com/cat.png",
                    name: "cat",
                    mimeType: "image/png",
                },
            ],
        }),
    };

    async function hostedCompletion(
        output: Record<string, unknown>[],
        stream: boolean,
    ) {
        const response = { status: "completed", output, usage: usage() };
        if (stream) {
            mockStream([
                ...output.flatMap((item, output_index) => [
                    `data: ${JSON.stringify({ type: "response.output_item.added", output_index, item })}\n\n`,
                    `data: ${JSON.stringify({ type: "response.output_item.done", output_index, item })}\n\n`,
                ]),
                `data: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
            ]);
        } else {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json(response),
            );
        }
        return callChatViaResponses([{ role: "user", content: "Run it" }], {
            model: "provider-model",
            modelConfig,
            stream,
        });
    }

    it.each([false, true])(
        "renders executed function pairs once, without client tool calls (stream=%s)",
        async (stream) => {
            const output = [
                hostedCall,
                hostedResult,
                {
                    type: "message",
                    id: "msg_after",
                    content: [
                        { type: "output_text", text: "Here is your image." },
                    ],
                },
            ];
            const completion = await hostedCompletion(output, stream);
            const events = stream
                ? await streamEvents(completion)
                : [completion];
            const content = stream
                ? events
                      .map((event) => event.choices?.[0]?.delta?.content ?? "")
                      .join("")
                : completion.choices?.[0].message?.content;
            if (typeof content !== "string")
                throw new Error("Expected text output");
            expect(content).toContain("Tool Executed");
            expect(content).toContain(
                "![Generated image](<https://example.com/cat.png>)",
            );
            expect(content?.split("<details")).toHaveLength(2);
            expect(content).toMatch(/Tool Executed[\s\S]*Here is your image/);
            expect(
                events.some(
                    (event) =>
                        event.choices?.[0]?.delta?.tool_calls ??
                        event.choices?.[0]?.message?.tool_calls,
                ),
            ).toBe(false);
            expect(
                events.some(
                    (event) => event.choices?.[0]?.finish_reason === "stop",
                ),
            ).toBe(true);
            expect(
                events.find((event) => event.usage)?.usage.prompt_tokens_details
                    .cache_write_tokens,
            ).toBe(2);
            if (stream) expect(events.at(-1)).toBe("[DONE]");
        },
    );

    it.each([false, true])(
        "preserves generic tool JSON containing content without MCP media rendering (stream=%s)",
        async (stream) => {
            const result = {
                answer: 42,
                content: [
                    { type: "application-record", value: "<keep this>" },
                    {
                        type: "resource_link",
                        uri: "https://example.com/domain-image.png",
                        name: "Domain data, not generated media",
                        mimeType: "image/png",
                    },
                ],
            };
            const completion = await hostedCompletion(
                [
                    { ...hostedCall, name: "lookup" },
                    { ...hostedResult, output: JSON.stringify(result) },
                ],
                stream,
            );
            const events = stream
                ? await streamEvents(completion)
                : [completion];
            const content = stream
                ? events
                      .map((event) => event.choices?.[0]?.delta?.content ?? "")
                      .join("")
                : completion.choices?.[0].message?.content;
            if (typeof content !== "string")
                throw new Error("Expected text output");
            expect(content).toContain("&quot;answer&quot;:42");
            expect(content).toContain("&quot;application-record&quot;");
            expect(content).toContain("&lt;keep this&gt;");
            expect(content).toContain("Domain data, not generated media");
            expect(content).not.toContain("![Generated image]");
            expect(content).not.toContain("output omitted");
            expect(content?.split("<details")).toHaveLength(2);
            expect(
                events.some(
                    (event) =>
                        event.choices?.[0]?.delta?.tool_calls ??
                        event.choices?.[0]?.message?.tool_calls,
                ),
            ).toBe(false);
        },
    );

    it.each([false, true])(
        "keeps generic hosted errors separate from pending client functions (stream=%s)",
        async (stream) => {
            const completion = await hostedCompletion(
                [
                    { ...hostedCall, name: "weather" },
                    {
                        ...hostedResult,
                        output: JSON.stringify({
                            isError: true,
                            content: [{ type: "text", text: "City not found" }],
                        }),
                    },
                    {
                        ...hostedCall,
                        id: "fc_client",
                        call_id: "call_client",
                        name: "ask_user",
                    },
                ],
                stream,
            );
            const events = stream
                ? await streamEvents(completion)
                : [completion];
            const content = stream
                ? events
                      .map((event) => event.choices?.[0]?.delta?.content ?? "")
                      .join("")
                : completion.choices?.[0].message?.content;
            expect(content).toContain("Tool Failed");
            expect(content).toContain("City not found");
            const calls = events.flatMap(
                (event) =>
                    event.choices?.[0]?.delta?.tool_calls ??
                    event.choices?.[0]?.message?.tool_calls ??
                    [],
            );
            expect(calls).toHaveLength(1);
            expect(calls[0]).toMatchObject({
                id: "call_client",
                function: { name: "ask_user" },
            });
            if (stream) expect(calls[0].index).toBe(0);
            expect(
                events.some(
                    (event) =>
                        event.choices?.[0]?.finish_reason === "tool_calls",
                ),
            ).toBe(true);
        },
    );

    it.each([false, true])(
        "rejects malformed, incomplete, duplicate and unmatched results without successful usage (stream=%s)",
        async (stream) => {
            for (const output of [
                [hostedResult],
                [hostedCall, { ...hostedResult, output: null }],
                [hostedCall, { ...hostedResult, status: "incomplete" }],
                [
                    hostedCall,
                    hostedResult,
                    { ...hostedResult, id: "fco_duplicate" },
                ],
                [
                    hostedCall,
                    { ...hostedCall, id: "fc_duplicate" },
                    hostedResult,
                ],
            ]) {
                if (!stream) {
                    await expect(
                        hostedCompletion(output, false),
                    ).rejects.toMatchObject({ status: 502 });
                } else {
                    // A failure before any output rejects the call; one after
                    // it ends the stream.
                    const completion = await hostedCompletion(
                        output,
                        true,
                    ).catch((error) => {
                        expect(error).toMatchObject({ status: 502 });
                    });
                    if (!completion) {
                        vi.restoreAllMocks();
                        continue;
                    }
                    const events = await streamEvents(completion);
                    expect(events.at(-1)).toMatchObject({
                        error: { type: "upstream_error" },
                    });
                    expect(events.some((event) => event.usage)).toBe(false);
                    expect(
                        events.some(
                            (event) => event.choices?.[0]?.delta?.tool_calls,
                        ),
                    ).toBe(false);
                    expect(events).not.toContain("[DONE]");
                }
                vi.restoreAllMocks();
            }
        },
    );

    it.each([false, true])(
        "still renders native provider MCP items (stream=%s)",
        async (stream) => {
            const completion = await hostedCompletion(
                [
                    {
                        type: "mcp_call",
                        id: "mcp_native",
                        server_label: "weather",
                        name: "lookup",
                        arguments: "{}",
                        status: "failed",
                        output: null,
                        error: {
                            type: "http_error",
                            code: 503,
                            message: "Weather service unavailable",
                        },
                    },
                ],
                stream,
            );
            const events = stream
                ? await streamEvents(completion)
                : [completion];
            const content = stream
                ? events
                      .map((event) => event.choices?.[0]?.delta?.content ?? "")
                      .join("")
                : completion.choices?.[0].message?.content;
            expect(content).toContain("Tool Failed");
            expect(content).toContain("Weather service unavailable");
            expect(
                events.some(
                    (event) => event.choices?.[0]?.finish_reason === "stop",
                ),
            ).toBe(true);
        },
    );

    it("recovers output carried only by done and terminal events", async () => {
        mockStream([
            'data: {"type":"response.output_text.done","item_id":"msg_1","content_index":0,"text":"Whole answer"}\n\n',
            `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                    id: "resp_terminal_only",
                    created_at: 456,
                    model: "provider-model",
                    status: "completed",
                    output: [
                        {
                            type: "message",
                            id: "msg_1",
                            content: [
                                { type: "output_text", text: "Whole answer" },
                            ],
                        },
                        {
                            type: "function_call",
                            id: "fc_1",
                            call_id: "call_1",
                            name: "weather",
                            arguments: "{}",
                        },
                    ],
                    usage: usage(),
                },
            })}\n\n`,
        ]);

        const completion = await callChatViaResponses(
            [{ role: "user", content: "Hi" }],
            { model: "provider-model", modelConfig, stream: true },
        );
        const events = await streamEvents(completion);

        expect(events[0].choices[0].delta).toEqual({
            role: "assistant",
            content: "",
        });
        expect(events[1].choices[0].delta).toEqual({
            content: "Whole answer",
        });
        expect(events[2].choices[0].delta.tool_calls[0]).toMatchObject({
            index: 0,
            id: "call_1",
            function: { name: "weather", arguments: "{}" },
        });
        expect(events[3].choices[0].finish_reason).toBe("tool_calls");
        expect(events[4]).toMatchObject({ choices: [], usage: {} });
        expect(events[5]).toBe("[DONE]");
    });

    it.each(["", "\n", "\n\n", "\r\n", "\r\n\r\n"])(
        "recovers buffered Chat output from an upstream stream ending in %j",
        async (ending) => {
            mockStream([
                `data: ${JSON.stringify({
                    type: "response.completed",
                    response: {
                        id: "resp_buffered_eof",
                        status: "completed",
                        output: [
                            {
                                type: "message",
                                id: "msg_1",
                                content: [
                                    { type: "output_text", text: "Sunny." },
                                ],
                            },
                        ],
                        usage: usage(),
                    },
                })}${ending}`,
            ]);
            const completion = await callChatViaResponses(
                [{ role: "user", content: "Hi" }],
                {
                    model: "provider-model",
                    modelConfig: {
                        ...modelConfig,
                        responsesStreamUpstream: true,
                    },
                },
            );
            expect(completion.choices?.[0]).toMatchObject({
                finish_reason: "stop",
                message: { content: "Sunny." },
            });
            expect(completion.usage?.total_tokens).toBe(15);
        },
    );

    it("rejects a truncated upstream stream when buffering a Chat response", async () => {
        mockStream([
            'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        ]);
        await expect(
            callChatViaResponses([{ role: "user", content: "Hi" }], {
                model: "provider-model",
                modelConfig: {
                    ...modelConfig,
                    responsesStreamUpstream: true,
                },
            }),
        ).rejects.toMatchObject({
            status: 502,
            message: expect.stringContaining("without a final response"),
        });
    });

    it("accepts a terminal SSE event closed by EOF", async () => {
        mockStream([
            `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                    id: "resp_eof",
                    status: "completed",
                    output: [],
                    usage: usage(),
                },
            })}`,
        ]);

        const completion = await callChatViaResponses(
            [{ role: "user", content: "Hi" }],
            { model: "provider-model", modelConfig, stream: true },
        );
        const events = await streamEvents(completion);

        expect(events.at(-2)).toMatchObject({ choices: [], usage: {} });
        expect(events.at(-1)).toBe("[DONE]");
    });

    it("recovers each terminal item without duplicating streamed text", async () => {
        mockStream([
            'data: {"type":"response.output_text.delta","item_id":"msg_1","content_index":0,"delta":"First"}\n\n',
            `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                    status: "completed",
                    output: [
                        {
                            type: "message",
                            id: "msg_1",
                            content: [
                                { type: "output_text", text: "First answer. " },
                            ],
                        },
                        {
                            type: "message",
                            id: "msg_2",
                            content: [
                                { type: "output_text", text: "Second answer." },
                            ],
                        },
                    ],
                    usage: usage(),
                },
            })}\n\n`,
        ]);
        const events = await streamEvents(
            await callChatViaResponses([{ role: "user", content: "Hi" }], {
                model: "provider-model",
                modelConfig,
                stream: true,
            }),
        );
        expect(
            events
                .flatMap((event) => event.choices ?? [])
                .map((choice) => choice.delta?.content ?? "")
                .join(""),
        ).toBe("First answer. Second answer.");
        expect(events.at(-1)).toBe("[DONE]");
    });

    it.each([
        ["server_error", { status: 502 }],
        [
            "rate_limit_exceeded",
            { status: 503, errorCode: "provider_rate_limit" },
        ],
        ["bio_policy", { status: 422 }],
        ["cyber_policy", { status: 422 }],
    ])(
        "rejects a stream that fails with %s before any output",
        async (code, expected) => {
            const item = { type: "reasoning", id: "rs_1", summary: [] };
            mockStream([
                'data: {"type":"response.created","response":{"id":"resp_1"}}\n\n',
                'data: {"type":"response.in_progress","response":{"id":"resp_1"}}\n\n',
                `data: ${JSON.stringify({ type: "response.output_item.added", item })}\n\n`,
                `data: ${JSON.stringify({
                    type: "response.failed",
                    response: {
                        status: "failed",
                        error: { code, message: "Try again" },
                    },
                })}\n\n`,
            ]);
            await expect(
                callChatViaResponses([{ role: "user", content: "Hi" }], {
                    model: "provider-model",
                    modelConfig,
                    stream: true,
                }),
            ).rejects.toMatchObject(expected);
        },
    );

    it("opens a stream that is still silent after 60 seconds", async () => {
        vi.useFakeTimers();
        try {
            let upstream!: ReadableStreamDefaultController<Uint8Array>;
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            upstream = controller;
                        },
                    }),
                    { headers: { "Content-Type": "text/event-stream" } },
                ),
            );
            let opened = false;
            const pending = callChatViaResponses(
                [{ role: "user", content: "Think hard" }],
                { model: "provider-model", modelConfig, stream: true },
            ).then((completion) => {
                opened = true;
                return completion;
            });
            await vi.advanceTimersByTimeAsync(59_000);
            expect(opened).toBe(false);
            await vi.advanceTimersByTimeAsync(1_000);
            const completion = await pending;

            upstream.enqueue(
                new TextEncoder().encode(
                    `data: ${JSON.stringify({
                        type: "response.completed",
                        response: {
                            status: "completed",
                            output: [],
                            usage: usage(),
                        },
                    })}\n\n`,
                ),
            );
            upstream.close();
            const events = await streamEvents(completion);
            expect(events[0].choices[0].delta.role).toBe("assistant");
            expect(
                events.filter((event) => event.choices?.[0]?.delta?.role),
            ).toHaveLength(1);
            expect(events.at(-1)).toBe("[DONE]");
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps every usage field of a failed JSON response private", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                status: "failed",
                error: {
                    code: "cyber_policy",
                    message: "Declined",
                    usage: usage(),
                },
                usage: usage(),
            }),
        );
        const error = await callChatViaResponses(
            [{ role: "user", content: "Hi" }],
            { model: "provider-model", modelConfig },
        ).catch((thrown) => thrown);
        expect(error).toMatchObject({ status: 422, unbilledUsage: usage() });
        expect(error.details).toEqual({
            error: { code: "cyber_policy", message: "Declined" },
        });
    });

    it.each(["cancelled", "reset"])(
        "stops the opening timer when a silent stream is %s",
        async (end) => {
            vi.useFakeTimers();
            try {
                let upstream!: ReadableStreamDefaultController<
                    Uint8Array<ArrayBuffer>
                >;
                const reader = responsesToChatStream(
                    new ReadableStream({
                        start(controller) {
                            upstream = controller;
                        },
                    }),
                    "provider-model",
                ).getReader();
                expect(vi.getTimerCount()).toBe(1);
                if (end === "cancelled") await reader.cancel();
                else {
                    const read = reader.read();
                    upstream.error(new Error("Connection reset"));
                    await expect(read).rejects.toThrow("Connection reset");
                }
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                vi.useRealTimers();
            }
        },
    );

    it.each([true, false])(
        "only trusts an opening agent payment refusal on managed streams (managed=%s)",
        async (managed) => {
            mockStream([
                'event: error\ndata: {"type":"error","code":"agent_error","message":"Payment required","status":402}\n\n',
            ]);
            await expect(
                callChatViaResponses([{ role: "user", content: "Hi" }], {
                    model: "provider-model",
                    modelConfig,
                    stream: true,
                    responsesFetcher: managed ? fetch : undefined,
                }),
            ).rejects.toMatchObject({
                status: managed ? 402 : 502,
                upstreamStatus: 402,
            });
        },
    );

    it("preserves a provider's top-level error after output and omits success markers", async () => {
        mockStream([
            'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
            'event: error\ndata: {"type":"error","message":"Provider capacity exhausted","code":"rate_limit_exceeded","param":null,"sequence_number":3}\n\n',
        ]);
        const events = await streamEvents(
            await callChatViaResponses([{ role: "user", content: "Hi" }], {
                model: "provider-model",
                modelConfig,
                stream: true,
            }),
        );
        expect(events).toHaveLength(3);
        expect(events[2]).toEqual({
            error: {
                message: "Provider capacity exhausted",
                code: "rate_limit_exceeded",
                type: "upstream_error",
            },
        });
    });

    it.each([false, true])(
        "keeps input video and output image tokens for billing (stream=%s)",
        async (stream) => {
            const response = {
                id: "resp_media",
                object: "response",
                model: "provider-model",
                status: "completed",
                output: [
                    {
                        type: "message",
                        content: [{ type: "output_text", text: "Done." }],
                    },
                ],
                usage: {
                    input_tokens: 1000,
                    input_tokens_details: { video_tokens: 900 },
                    output_tokens: 600,
                    output_tokens_details: { image_tokens: 500 },
                    total_tokens: 1600,
                },
            };
            if (stream)
                mockStream([
                    `data: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
                ]);
            else
                vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                    Response.json(response),
                );
            const completion = await callChatViaResponses(
                [{ role: "user", content: "Hi" }],
                { model: "provider-model", modelConfig, stream },
            );
            const usage = stream
                ? (await streamEvents(completion)).find((event) => event.usage)
                      ?.usage
                : completion.usage;

            expect(openaiUsageToUsage(usage)).toMatchObject({
                promptTextTokens: 100,
                promptVideoTokens: 900,
                completionTextTokens: 100,
                completionImageTokens: 500,
            });
        },
    );

    it("fails closed when non-streaming usage is absent", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                id: "resp_no_usage",
                object: "response",
                model: "provider-model",
                status: "completed",
                output: [],
            }),
        );

        await expect(
            callChatViaResponses([{ role: "user", content: "Hi" }], {
                model: "provider-model",
                modelConfig,
            }),
        ).rejects.toMatchObject({
            status: 502,
            message: expect.stringContaining("omitted usage"),
        });
    });

    it("fails closed when streaming usage is absent", async () => {
        mockStream([
            'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
            'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
        ]);
        const completion = await callChatViaResponses(
            [{ role: "user", content: "Hi" }],
            { model: "provider-model", modelConfig, stream: true },
        );
        completion.responseStream = requireChatStreamUsage(
            completion.responseStream as ReadableStream<
                Uint8Array<ArrayBuffer>
            >,
        );
        const events = await streamEvents(completion);

        expect(events).toContainEqual({
            error: {
                message: "Responses provider omitted valid terminal usage",
                type: "upstream_error",
                code: "usage_missing",
            },
        });
        expect(events).not.toContain("[DONE]");
    });

    it.each([
        ["n", { n: 2 }],
        ["stop", { stop: ["END"] }],
        ["logit_bias", { logit_bias: { "1": 1 } }],
        ["logprobs", { logprobs: true }],
        ["legacy functions", { functions: [{ name: "old" }] }],
        ["stored state", { store: true }],
        ["previous response", { previous_response_id: "resp_previous" }],
        ["conversation", { conversation: "conv_previous" }],
        ["background", { background: true }],
        [
            "hosted search",
            { web_search_options: { search_context_size: "low" } },
        ],
    ])(
        "rejects unsupported %s before calling upstream",
        async (_name, extra) => {
            const fetchSpy = vi.spyOn(globalThis, "fetch");
            await expect(
                callChatViaResponses([{ role: "user", content: "Hi" }], {
                    model: "provider-model",
                    modelConfig,
                    ...extra,
                } as TransformOptions),
            ).rejects.toMatchObject({
                status: 400,
                errorCode: "unsupported_parameter",
            });
            expect(fetchSpy).not.toHaveBeenCalled();
        },
    );

    it("ignores seed and repetition_penalty without changing mapped controls", () => {
        const options = {
            model: "provider-model",
            seed: 42,
            repetition_penalty: 1.1,
            temperature: 0.7,
            max_tokens: 128,
        };
        const request = chatToResponsesRequest(
            [{ role: "user", content: "Hi" }],
            options,
        );
        expect(request).not.toHaveProperty("seed");
        expect(request).not.toHaveProperty("repetition_penalty");
        expect(request).toMatchObject({
            temperature: 0.7,
            max_output_tokens: 128,
        });
        expect(options.seed).toBe(42);
    });

    it("accepts named messages and drops the unsupported name field", () => {
        expect(
            chatToResponsesRequest(
                [
                    { role: "user", name: "alice", content: "Hi" },
                    {
                        role: "tool",
                        name: "weather",
                        tool_call_id: "call_1",
                        content: "sunny",
                    },
                ],
                { model: "provider-model" },
            ).input,
        ).toEqual([
            {
                role: "user",
                content: [{ type: "input_text", text: "Hi" }],
            },
            {
                type: "function_call_output",
                call_id: "call_1",
                output: "sunny",
            },
        ]);
    });

    it("rejects non-text tool output", async () => {
        await expect(
            callChatViaResponses(
                [
                    {
                        role: "tool",
                        tool_call_id: "call_1",
                        content: [
                            { type: "image_url", image_url: { url: "x" } },
                        ],
                    },
                ] as ChatMessage[],
                { model: "provider-model", modelConfig },
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "unsupported_parameter",
        });
    });

    it("surfaces provider errors and truncated streams without DONE", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                { error: { message: "bad request" } },
                { status: 400 },
            ),
        );
        await expect(
            callChatViaResponses([{ role: "user", content: "Hi" }], {
                model: "provider-model",
                modelConfig,
            }),
        ).rejects.toMatchObject({ status: 400, upstreamStatus: 400 });

        mockStream([
            'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        ]);
        const streamed = await callChatViaResponses(
            [{ role: "user", content: "Hi" }],
            { model: "provider-model", modelConfig, stream: true },
        );
        const events = await streamEvents(streamed);
        expect(events).toContainEqual({
            error: {
                message:
                    "Responses provider ended unexpectedly before completion",
                type: "upstream_error",
                code: "upstream_error",
            },
        });
        expect(events).not.toContain("[DONE]");
    });
});

it("keeps Vercel Sonar citation IDs in order and bills its gateway receipt", async () => {
    const endpoint = "https://ai-gateway.vercel.sh/v4/ai/language-model";
    const response = {
        status: "completed",
        output: [
            {
                type: "search_results",
                results: [
                    { id: 2, url: "https://second.example" },
                    { id: 1, url: "https://first.example" },
                ],
            },
            {
                type: "message",
                content: [{ type: "output_text", text: "A [1] and B [2]." }],
            },
        ],
        usage: {
            ...usage(),
            cost: { currency: "USD", total_cost: 0.01 },
            tool_calls_details: { search_web: { invocation: 1 } },
        },
    };
    const config = {
        ...modelConfig,
        responsesEndpoint: endpoint,
        vercelSonar: true,
        responsesStreamUpstream: true,
        responsesDefaults: {
            tools: [
                {
                    type: "web_search",
                    filters: { search_domain_filter: ["example.org"] },
                },
            ],
            tool_choice: "required",
        },
    };
    const fetcher: typeof fetch = async (_url, init) => {
        const wire = JSON.parse(String(init?.body));
        expect(wire).toMatchObject({
            includeRawChunks: true,
            providerOptions: {
                gateway: { only: ["perplexity"] },
                perplexity: config.responsesDefaults,
            },
        });
        const parts = [
            { type: "raw", rawValue: { type: "response.completed", response } },
            {
                type: "finish",
                providerMetadata: { gateway: { cost: "0.007" } },
            },
        ];
        return new Response(
            parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""),
            { headers: { "Content-Type": "text/event-stream" } },
        );
    };
    const result = await callChatViaResponses(
        [{ role: "user", content: "Search" }],
        { model: "perplexity/sonar", modelConfig: config },
        fetcher,
    );
    expect(result.citations).toEqual([
        "https://first.example",
        "https://second.example",
    ]);
    expect(result.usage).toMatchObject({
        cost: 0.007,
        server_tool_use_details: { web_search_requests: 1 },
    });
});
