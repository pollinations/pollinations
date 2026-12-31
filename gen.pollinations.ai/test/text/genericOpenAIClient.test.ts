import { errorCategory } from "@shared/error.ts";
import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    isRetryableFallbackError,
    withModelFallback,
} from "../../src/fallback.ts";
import { createChatStreamUsageValidator } from "../../src/text/chat/usage.js";
import { throwTextError } from "../../src/text/errors.js";
import { genericOpenAIClient } from "../../src/text/genericOpenAIClient.js";
import { callChatViaResponses } from "../../src/text/responses/chatClient.js";
import { responsesToChatCompletion } from "../../src/text/responses/chatResponse.js";
import { resolveModelConfig } from "../../src/text/utils/modelResolver.js";

afterEach(() => {
    vi.restoreAllMocks();
});

describe("genericOpenAIClient", () => {
    it.each([503, 429])(
        "rejects an opening SSE provider error (%s) before accepting the stream",
        async (code) => {
            const details = {
                code,
                message:
                    "Service temporarily unavailable due to high load, please retry.",
                metadata: { error_type: "provider_overloaded" },
            };
            const event = JSON.stringify({
                model: "unknown",
                choices: [],
                error: details,
            });
            const encoder = new TextEncoder();
            const cancel = vi.fn();
            const fragments = [
                `data: ${event.slice(0, 30)}`,
                `${event.slice(30)}\r\n\r\n`,
            ];
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    const fragment = fragments.shift();
                    if (fragment) controller.enqueue(encoder.encode(fragment));
                },
                cancel,
            });
            const error = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "mistralai/mistral-small-2603", stream: true },
                {
                    endpoint: "https://openrouter.ai/api/v1/chat/completions",
                    fetcher: async () =>
                        new Response(body, {
                            headers: {
                                "content-type": "text/event-stream",
                                "x-request-id": "failed-stream",
                            },
                        }),
                },
            ).catch((error) => error);

            expect(error).toBeInstanceOf(Error);
            expect(error).toMatchObject({
                status: code === 429 ? 502 : 503,
                upstreamStatus: code,
                message: details.message,
                responseBody: event,
                requestUrl: new URL(
                    "https://openrouter.ai/api/v1/chat/completions",
                ),
            });
            expect(isRetryableFallbackError(error)).toBe(true);
            expect(cancel).toHaveBeenCalledOnce();
        },
    );

    it.each([
        // Reasoning on Mistral Small 4 also returns content as thinking chunks.
        ["mistralai/mistral-small-4", false],
        ["mistralai/mistral-small-4", true],
    ] as const)(
        "normalizes configured Mistral thinking chunks and preserves usage (%s stream=%s)",
        async (model, stream) => {
            const usage = {
                prompt_tokens: 2,
                completion_tokens: 7,
                total_tokens: 9,
            };
            const content = [
                {
                    type: "thinking",
                    thinking: [{ type: "text", text: "Checking." }],
                    closed: true,
                },
                { type: "text", text: "391" },
            ];
            const payload = {
                choices: [
                    {
                        [stream ? "delta" : "message"]: {
                            role: "assistant",
                            content,
                        },
                        finish_reason: "stop",
                    },
                ],
                usage,
            };
            const resolved = resolveModelConfig([], {
                model,
                stream,
            });
            const completion = await genericOpenAIClient(
                [{ role: "user", content: "17 * 23" }],
                resolved.options,
                {
                    endpoint: "https://api.mistral.ai/v1/chat/completions",
                    fetcher: async () =>
                        stream
                            ? new Response(
                                  `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,
                              )
                            : Response.json(payload),
                },
            );
            const result = stream
                ? JSON.parse(
                      (await new Response(completion.responseStream).text())
                          .split("\n")[0]
                          .slice(6),
                  )
                : completion;
            expect(
                result.choices[0][stream ? "delta" : "message"],
            ).toMatchObject({
                content: "391",
                reasoning_content: "Checking.",
            });
            expect(result.usage).toEqual(usage);
        },
    );

    it("does not retry an opening SSE content-policy rejection", async () => {
        const error = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model", stream: true },
            {
                endpoint: "https://provider.test/chat",
                fetcher: async () =>
                    new Response(
                        'data: {"error":{"code":403,"message":"PROHIBITED_CONTENT"}}\n\n',
                        { headers: { "content-type": "text/event-stream" } },
                    ),
            },
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
            upstreamStatus: 403,
        });
        expect(isRetryableFallbackError(error)).toBe(false);
    });

    it.each([
        'data: {"choices":[{"delta":{"content":"Hello café"}}]}\n\n',
        ": OPENROUTER PROCESSING\n\n",
    ])(
        "preserves a late SSE error after the opening frame, even in the same chunk: %s",
        async (first) => {
            const wire =
                first +
                'data: {"error":{"code":503,"message":"provider stopped"}}\n\n' +
                "data: [DONE]\n\n";
            const completion = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model", stream: true },
                {
                    endpoint: "https://provider.test/chat",
                    fetcher: async () =>
                        new Response(wire, {
                            headers: { "content-type": "text/event-stream" },
                        }),
                },
            );
            await expect(
                new Response(completion.responseStream).text(),
            ).resolves.toBe(wire);
        },
    );

    it.each([
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
        ": OPENROUTER PROCESSING\n\n",
    ])(
        "forwards the opening frame without waiting for completion and cancels upstream: %s",
        async (first) => {
            const cancel = vi.fn();
            const completion = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model", stream: true },
                {
                    endpoint: "https://provider.test/chat",
                    fetcher: async () =>
                        new Response(
                            new ReadableStream({
                                start(controller) {
                                    controller.enqueue(
                                        new TextEncoder().encode(first),
                                    );
                                },
                                cancel,
                            }),
                            {
                                headers: {
                                    "content-type": "text/event-stream",
                                },
                            },
                        ),
                },
            );
            if (!completion.responseStream)
                throw new Error("Expected a stream");
            const reader = completion.responseStream.getReader();
            const chunk = await reader.read();
            expect(new TextDecoder().decode(chunk.value)).toBe(first);
            await reader.cancel("client disconnected");
            expect(cancel).toHaveBeenCalledWith("client disconnected");
        },
    );

    it("stops looking ahead when an opening SSE frame is oversized", async () => {
        const prefix = `: ${"x".repeat(70_000)}`;
        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model", stream: true },
            {
                endpoint: "https://provider.test/chat",
                fetcher: async () =>
                    new Response(
                        new ReadableStream({
                            start(controller) {
                                controller.enqueue(
                                    new TextEncoder().encode(prefix),
                                );
                            },
                        }),
                        { headers: { "content-type": "text/event-stream" } },
                    ),
            },
        );
        if (!completion.responseStream) throw new Error("Expected a stream");
        const reader = completion.responseStream.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe(
            prefix,
        );
        await reader.cancel();
    });

    it("translates Mistral request controls while hiding reasoning locally", async () => {
        const resolved = resolveModelConfig([], {
            model: "mistralai/mistral-small-4",
            seed: 42,
            include_reasoning: false,
            reasoning: { effort: "high" },
        });
        const completion = await genericOpenAIClient(
            [{ role: "user", content: "17 * 23" }],
            resolved.options,
            {
                endpoint: "https://api.mistral.ai/v1/chat/completions",
                fetcher: async (_url, init) => {
                    const body = JSON.parse(String(init?.body));
                    expect(body).toMatchObject({
                        random_seed: 42,
                        reasoning_effort: "high",
                    });
                    expect(body).not.toHaveProperty("seed");
                    expect(body).not.toHaveProperty("reasoning");
                    expect(body).not.toHaveProperty("include_reasoning");
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: [
                                        {
                                            type: "thinking",
                                            thinking: [
                                                {
                                                    type: "text",
                                                    text: "Checking.",
                                                },
                                            ],
                                        },
                                        { type: "text", text: "391" },
                                    ],
                                },
                            },
                        ],
                        usage: {
                            prompt_tokens: 2,
                            completion_tokens: 7,
                            total_tokens: 9,
                        },
                    });
                },
            },
        );
        expect(completion.choices?.[0].message?.content).toBe("391");
        expect(completion.choices?.[0].message).not.toHaveProperty(
            "reasoning_content",
        );
        expect(completion.usage?.completion_tokens).toBe(7);
    });

    it.each([false, true])(
        "returns reusable assistant messages when optional provider fields are null (tools=%s)",
        async (tools) => {
            const message = {
                role: "assistant",
                content: tools ? null : "hello",
                name: null,
                tool_calls: tools
                    ? [
                          {
                              id: "call_1",
                              type: "function",
                              function: {
                                  name: "get_temperature",
                                  arguments: '{"city":"Berlin"}',
                              },
                          },
                      ]
                    : null,
            };
            const completion = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                {
                    endpoint: "https://provider.test/chat",
                    fetcher: async () =>
                        Response.json({
                            choices: [{ message, finish_reason: "stop" }],
                            usage: {
                                prompt_tokens: 2,
                                completion_tokens: 1,
                                total_tokens: 3,
                            },
                        }),
                },
            );
            const returned = completion.choices?.[0]?.message;
            expect(
                CreateChatCompletionRequestSchema.safeParse({
                    model: "provider-model",
                    messages: [returned],
                }).success,
            ).toBe(true);
            expect(returned?.content).toBe(message.content);
            expect(returned).not.toHaveProperty("name");
            if (tools) expect(returned?.tool_calls).toEqual(message.tool_calls);
            else expect(returned).not.toHaveProperty("tool_calls");
        },
    );

    it.each([
        [false, { reasoning: { enabled: true, exclude: true } }],
        [true, { reasoning: { enabled: true, exclude: true } }],
        [false, { include_reasoning: false }],
        [true, { include_reasoning: false }],
    ] as const)(
        "hides excluded reasoning without changing usage (stream=%s, controls=%j)",
        async (stream, controls) => {
            const usage = {
                prompt_tokens: 2,
                completion_tokens: 7,
                total_tokens: 9,
            };
            const message = {
                role: "assistant",
                content: "answer",
                reasoning_content: "private",
                reasoning: "private",
                reasoning_details: [{ text: "private" }],
            };
            const payload = {
                choices: [
                    {
                        index: 0,
                        [stream ? "delta" : "message"]: message,
                        finish_reason: "stop",
                    },
                ],
                usage,
            };
            const response = stream
                ? new Response(`id: 1\ndata: ${JSON.stringify(payload)}`)
                : Response.json(payload);
            const completion = await genericOpenAIClient(
                [{ role: "user", content: "hi" }],
                {
                    model: "test",
                    stream,
                    ...controls,
                },
                {
                    endpoint: "https://provider.test/chat",
                    fetcher: async () => response,
                },
            );
            const body = stream
                ? await new Response(completion.responseStream).text()
                : JSON.stringify(completion);
            expect(body).toContain("answer");
            expect(body).not.toContain("private");
            expect(body).not.toContain('"reasoning_content"');
            if (stream) {
                expect(body).toContain("id: 1");
                expect(body).toContain("[DONE]");
                expect(body).toContain(JSON.stringify(usage));
            } else expect(completion.usage).toEqual(usage);
        },
    );

    it("keeps an embedded quota error retryable when diagnostics echo moderation words", async () => {
        const responseBody = JSON.stringify({
            error: {
                message: "Provider rate limited",
                code: 429,
                details: { diagnostic: "quota reached" },
            },
            request: { prompt: "Explain the NSFW label" },
        });
        const fetcher = vi.fn(async () => new Response(responseBody));
        const error = await genericOpenAIClient(
            [{ role: "user", content: "test" }],
            { model: "test-model" },
            { endpoint: "https://provider.test/chat", fetcher },
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 429,
            responseBody,
        });
        expect(isRetryableFallbackError(error)).toBe(true);
    });

    it.each([400, 429, 503])(
        "does not classify an echoed prompt as moderation in an HTTP %s error",
        async (status) => {
            const responseBody = JSON.stringify({
                error: { message: "Provider returned error", code: status },
                request: { prompt: "Explain the NSFW label" },
            });
            const error = await genericOpenAIClient(
                [{ role: "user", content: "Explain the NSFW label" }],
                { model: "test-model" },
                {
                    endpoint: "https://provider.test/chat",
                    fetcher: async () => new Response(responseBody, { status }),
                },
            ).catch((error) => error);
            expect(error).toMatchObject({
                status: status === 429 ? 502 : status,
                upstreamStatus: status,
                responseBody,
            });
            expect(isRetryableFallbackError(error)).toBe(status !== 400);
        },
    );

    const validationErrors = [
        {
            detail: [
                {
                    type: "string_type",
                    loc: ["body", "messages", 0],
                    msg: "Input should be a valid string",
                    input: "Explain inappropriate and NSFW content",
                },
            ],
        },
        {
            error: {
                message: "Invalid request",
                input: "Explain the NSFW label",
            },
        },
        {
            error: {
                message: "Invalid schema for function 'report_nsfw'",
            },
        },
        {
            error: {
                message:
                    'Input should be valid [type=int, input_value="flagged", input_type=str]',
            },
        },
        ...[
            "['nsfw example']",
            "{'content': \"it's flagged as nsfw\"}",
            "'a]b, nsfw ...'",
        ].map((value) => ({
            error: {
                message: `Input should be a valid string [type=string_type, input_value=${value}, input_type=list]`,
            },
        })),
        {
            detail: "2 validation errors\nInput should be a valid string [type=string_type, input_value=['nsfw\nexample'], input_type=list]\nInput should be a valid integer [type=int_type, input_value=['flagged'], input_type=list]",
        },
    ];
    it.each(
        validationErrors.flatMap((body) => [
            [400, body],
            [422, body],
        ]),
    )(
        "does not call a %s validation error that echoes the input a refusal: %j",
        async (status, body) => {
            const respond = async () => Response.json(body, { status });
            const messages = [{ role: "user", content: "hello" }];
            const chat = await genericOpenAIClient(
                messages,
                { model: "test-model" },
                { endpoint: "https://provider.test/chat", fetcher: respond },
            ).catch((error) => error);
            const responses = await callChatViaResponses(
                messages,
                {
                    model: "test-model",
                    modelConfig: {
                        responsesEndpoint: "https://provider.test/responses",
                        authKey: "test",
                    },
                },
                respond,
            ).catch((error) => error);
            for (const error of [chat, responses]) {
                expect(error).toMatchObject({ status, upstreamStatus: status });
                expect(error.errorCode).toBeUndefined();
            }
        },
    );

    it.each([
        { error: { message: "Error", metadata: { raw: "Content flagged" } } },
        {
            error: {
                message: "Error",
                metadata: {
                    raw: '{"error":{"message":"Bad","code":"content_filter"}}',
                },
            },
        },
        { error: { message: "I can't help with that request." } },
        { detail: "Content flagged for violence" },
    ])("labels a refusal named in a provider error field: %j", async (body) => {
        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "test-model" },
                {
                    endpoint: "https://provider.test/chat",
                    fetcher: async () => Response.json(body, { status: 400 }),
                },
            ),
        ).rejects.toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
        });
    });

    it.each([200, 429])(
        "retains the complete raw provider envelope at HTTP %s",
        async (status) => {
            const rawBody = JSON.stringify(
                {
                    error: {
                        message: "Provider unavailable",
                        code: 429,
                        details: { diagnostic: "inner detail" },
                    },
                    providerTrace: {
                        token: "provider-test-token",
                        data: "x".repeat(20000),
                    },
                },
                null,
                2,
            );
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(rawBody, { status }),
            );
            await expect(
                genericOpenAIClient(
                    [{ role: "user", content: "test" }],
                    { model: "test-model" },
                    { endpoint: "https://provider.test/chat" },
                ),
            ).rejects.toMatchObject({
                status: 502,
                upstreamStatus: 429,
                responseBody: rawBody,
            });
        },
    );

    it("retains malformed successful response bodies for diagnostics", async () => {
        const rawBody = "<html>upstream gateway failure</html>";
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(rawBody));
        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "test" }],
                { model: "test-model" },
                { endpoint: "https://provider.test/chat" },
            ),
        ).rejects.toMatchObject({
            status: 502,
            upstreamStatus: 200,
            responseBody: rawBody,
        });
    });

    it.each([
        [
            "a blocked region",
            "https://api.fireworks.ai/inference/v1",
            { "html-message": "<!DOCTYPE html><html>Forbidden</html>" },
            403,
        ],
        [
            "a Fireworks key error",
            "https://api.fireworks.ai/inference/v1",
            { error: { message: "Forbidden" } },
            502,
        ],
        [
            "another host's HTML 403",
            "https://community.test/v1",
            { "html-message": "<!DOCTYPE html><html>Forbidden</html>" },
            502,
        ],
    ])(
        "answers %s with its own status and keeps the fallback",
        async (_name, customHost, body, status) => {
            const failure = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                {
                    model: "provider-model",
                    modelConfig: {
                        provider: "openai",
                        "custom-host": customHost,
                    },
                },
                {
                    endpoint: "https://portkey.test/chat",
                    fetcher: async () => Response.json(body, { status: 403 }),
                },
            ).catch((error) => error);
            expect(failure).toMatchObject({ status, upstreamStatus: 403 });
            expect(isRetryableFallbackError(failure)).toBe(true);
        },
    );

    it("reports Portkey's timeout as a 504 that starts a fallback", async () => {
        const details = {
            error: {
                type: "timeout_error",
                message:
                    "Request exceeded the timeout sent in the request: 290000ms",
            },
        };
        const fetcher = vi.fn(async () =>
            Response.json(details, { status: 408 }),
        );
        const failure = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            { endpoint: "https://portkey.test/chat", fetcher },
        ).catch((error) => error);
        expect(failure).toMatchObject({
            status: 504,
            upstreamStatus: 408,
            details,
        });
        expect(isRetryableFallbackError(failure)).toBe(true);
        expect(fetcher).toHaveBeenCalledOnce();
    });

    it("uses a configured service-binding fetcher", async () => {
        const fetcher = vi.fn(async () =>
            Response.json({
                model: "provider-model",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "ok" },
                        finish_reason: "stop",
                    },
                ],
            }),
        );
        const globalFetch = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("unexpected public fetch"));

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            {
                endpoint: "https://portkey.myceli.ai/v1/chat/completions",
                fetcher,
            },
        );

        expect(fetcher).toHaveBeenCalledOnce();
        expect(fetcher).toHaveBeenCalledWith(
            "https://portkey.myceli.ai/v1/chat/completions",
            expect.objectContaining({ method: "POST" }),
        );
        expect(globalFetch).not.toHaveBeenCalled();
        expect(completion.choices?.[0]?.message?.content).toBe("ok");
    });

    it("normalizes provider stop to length at the configured token limit", async () => {
        let upstreamBody: Record<string, unknown> | undefined;

        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (_input, init) => {
                upstreamBody = JSON.parse(String(init?.body));
                return Response.json({
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: "assistant",
                                content: "truncated",
                            },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 3,
                        completion_tokens: 1,
                        total_tokens: 4,
                    },
                });
            },
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "write several words" }],
            {
                model: "provider-model",
                max_tokens: 1,
                normalizeFinishReasonAtTokenLimit: true,
            },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(completion.choices?.[0]?.finish_reason).toBe("length");
        expect(upstreamBody).not.toHaveProperty(
            "normalizeFinishReasonAtTokenLimit",
        );
    });

    it("does not send internal gateway options in the upstream JSON body", async () => {
        let upstreamBody: Record<string, unknown> | undefined;

        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (input, init) => {
                expect(input).toBe("https://portkey.test/chat");
                expect(init?.signal).toBeUndefined();
                expect(new Headers(init?.headers).get("authorization")).toBe(
                    "Bearer secret",
                );
                upstreamBody = JSON.parse(String(init?.body));
                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: "assistant",
                                content: "ok",
                            },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                });
            },
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            {
                model: "provider-model",
                modelConfig: { provider: "azure-openai" },
                modelDef: { name: "openai/gpt-5-nano" },
                requestedModel: "openai/gpt-5-nano",
                userApiKey: "sk_should_not_leak",
                key: "body_key_should_not_leak",
                portkeyGatewayUrl: "https://portkey.test",
                additionalHeaders: { Authorization: "Bearer secret" },
                temperature: 1,
            },
            {
                endpoint: "https://portkey.test/chat",
                additionalHeaders: { Authorization: "Bearer secret" },
            },
        );

        expect(upstreamBody).toMatchObject({
            model: "provider-model",
            messages: [{ role: "user", content: "hello" }],
            temperature: 1,
        });
        expect(upstreamBody).not.toHaveProperty("additionalHeaders");
        expect(upstreamBody).not.toHaveProperty("modelConfig");
        expect(upstreamBody).not.toHaveProperty("modelDef");
        expect(upstreamBody).not.toHaveProperty("portkeyGatewayUrl");
        expect(upstreamBody).not.toHaveProperty("requestedModel");
        expect(upstreamBody).not.toHaveProperty("userApiKey");
        expect(upstreamBody).not.toHaveProperty("key");
        expect(completion.upstreamRequestUrl?.href).toBe(
            "https://portkey.test/chat",
        );
        expect(
            Object.prototype.propertyIsEnumerable.call(
                completion,
                "upstreamRequestUrl",
            ),
        ).toBe(false);
        expect(JSON.stringify({ ...completion })).not.toContain(
            "upstreamRequestUrl",
        );
    });

    it("keeps the provider's request ID for tracking, off the response body", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                {
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                },
                { headers: { "apim-request-id": "azure-request-1" } },
            ),
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            { endpoint: "https://azure.test/chat" },
        );

        expect(completion.upstreamRequestId).toBe("azure-request-1");
        expect(JSON.stringify({ ...completion })).not.toContain(
            "azure-request-1",
        );
    });

    it("strips top-level null options while preserving nested provider payloads", async () => {
        let upstreamBody: Record<string, unknown> | undefined;

        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (_input, init) => {
                upstreamBody = JSON.parse(String(init?.body));
                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                });
            },
        );

        await genericOpenAIClient(
            [
                {
                    role: "assistant",
                    tool_calls: [{ id: "call_1", type: "function" }],
                    content: null,
                    provider_message_option: "kept",
                },
            ],
            {
                model: "provider-model",
                audio: null as unknown as Record<string, unknown>,
                modalities: null as unknown as string[],
                response_format: null as unknown as { type: string },
                stream_options: null as unknown as Record<string, unknown>,
                temperature: null as unknown as number,
                tools: [
                    {
                        type: "function",
                        function: {
                            name: "lookup",
                            parameters: {
                                type: "object",
                                properties: {
                                    value: { type: "string", default: null },
                                },
                            },
                        },
                    },
                ],
            },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(upstreamBody).toEqual({
            model: "provider-model",
            messages: [
                {
                    role: "assistant",
                    content: null,
                    tool_calls: [{ id: "call_1", type: "function" }],
                    provider_message_option: "kept",
                },
            ],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "lookup",
                        parameters: {
                            type: "object",
                            properties: {
                                value: { type: "string", default: null },
                            },
                        },
                    },
                },
            ],
        });
    });

    it("drops invalid optional message names before sending upstream", async () => {
        let upstreamBody: Record<string, unknown> | undefined;

        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (_input, init) => {
                upstreamBody = JSON.parse(String(init?.body));
                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: "assistant",
                                content: "ok",
                            },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                });
            },
        );

        await genericOpenAIClient(
            [
                { role: "user", name: "valid_name-1", content: "hello" },
                { role: "user", name: "", content: "empty" },
                {
                    role: "user",
                    name: 42 as unknown as string,
                    content: "number",
                },
                {
                    role: "user",
                    name: { value: "tool" } as unknown as string,
                    content: "object",
                },
                { role: "user", name: "foo.bar", content: "dot" },
                { role: "assistant", name: "a@b", content: "at" },
                { role: "system", name: "a".repeat(65), content: "long" },
            ],
            { model: "provider-model" },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(upstreamBody?.messages).toEqual([
            { role: "user", name: "valid_name-1", content: "hello" },
            { role: "user", content: "empty" },
            { role: "user", content: "number" },
            { role: "user", content: "object" },
            { role: "user", content: "dot" },
            { role: "assistant", content: "at" },
            { role: "system", content: "long" },
        ]);
    });

    it("preserves valid semantic tool and function message names", async () => {
        let upstreamBody: Record<string, unknown> | undefined;

        vi.spyOn(globalThis, "fetch").mockImplementationOnce(
            async (_input, init) => {
                upstreamBody = JSON.parse(String(init?.body));
                return Response.json({
                    id: "chatcmpl_test",
                    object: "chat.completion",
                    model: "provider-model",
                    choices: [
                        {
                            index: 0,
                            message: {
                                role: "assistant",
                                content: "ok",
                            },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                });
            },
        );

        await genericOpenAIClient(
            [
                {
                    role: "tool",
                    name: "lookup_weather",
                    tool_call_id: "call_1",
                    content: "{}",
                },
                { role: "function", name: "legacy_lookup", content: "{}" },
            ],
            { model: "provider-model" },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(upstreamBody?.messages).toEqual([
            {
                role: "tool",
                name: "lookup_weather",
                tool_call_id: "call_1",
                content: "{}",
            },
            { role: "function", name: "legacy_lookup", content: "{}" },
        ]);
    });

    it("rejects invalid semantic tool and function message names", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            genericOpenAIClient(
                [{ role: "function", name: "legacy.lookup", content: "{}" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({ status: 400 });

        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("maps upstream 429 to 502 while preserving upstream status", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                { error: { message: "rate limited" } },
                { status: 429, statusText: "Too Many Requests" },
            ),
        );

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({ status: 502, upstreamStatus: 429 });
    });

    it("maps an unsupported image URL format to a client error", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                {
                    error: {
                        message:
                            "Unsupported image format for URL: https://example.com/video.mp4",
                    },
                },
                { status: 415, statusText: "Unsupported Media Type" },
            ),
        );

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({ status: 415, upstreamStatus: 415 });
    });

    it.each([
        ["I can't help with that request.", 422],
        ["API key lacks access to this model", 502],
    ])(
        "distinguishes xAI refusal from account permissions: %s",
        async (message, status) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json(
                    {
                        error: {
                            message: "Provider returned error",
                            code: 403,
                            metadata: {
                                provider_name: "xAI",
                                raw: JSON.stringify({
                                    code: "permission-denied",
                                    error: message,
                                }),
                            },
                        },
                    },
                    { status: 403 },
                ),
            );
            const error = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ).catch((error) => error);
            expect(error).toMatchObject({ status, upstreamStatus: 403 });
            expect(isRetryableFallbackError(error)).toBe(status >= 500);
        },
    );

    it("returns a Responses refusal named only in the message as a 422", () => {
        expect(() =>
            responsesToChatCompletion(
                {
                    status: "failed",
                    error: {
                        code: "invalid_prompt",
                        message:
                            "This content was flagged for possible cybersecurity risk.",
                    },
                },
                "provider-model",
                new URL("https://provider.test/responses"),
            ),
        ).toThrow(
            expect.objectContaining({
                status: 422,
                errorCode: "content_policy_violation",
            }),
        );
    });

    // OpenRouter 403s: the typed error_type decides, not the message wording.
    const openRouter403s = [
        ["refusal", "Provider returned error", 422],
        ["content_policy_violation", "Provider returned error", 422],
        ["authentication", "Invalid credentials", 502],
        [
            "permission_denied",
            "Request blocked by the content filter guardrail",
            502,
        ],
        [undefined, "Request blocked: prompt injection patterns detected", 502],
        [
            undefined,
            "Budget limit exceeded (weekly limit). Contact your org admin.",
            502,
        ],
    ] as const;

    it.each(openRouter403s)(
        "classifies an OpenRouter Chat 403 typed %s",
        async (errorType, message, status) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json(
                    {
                        error: {
                            message,
                            code: 403,
                            metadata: { error_type: errorType },
                        },
                    },
                    { status: 403 },
                ),
            );
            const error = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ).catch((error) => error);
            expect(error).toMatchObject({ status, upstreamStatus: 403 });
            expect(isRetryableFallbackError(error)).toBe(status >= 500);
        },
    );

    it.each(openRouter403s)(
        "classifies an OpenRouter Responses failure typed %s",
        (errorType, message, status) => {
            let error: unknown;
            try {
                responsesToChatCompletion(
                    {
                        status: "failed",
                        error: { code: "server_error", message },
                        error_type: errorType,
                    },
                    "provider-model",
                    new URL("https://openrouter.test/responses"),
                );
            } catch (thrown) {
                error = thrown;
            }
            const upstream = Object.assign(error as Error, {
                upstreamStatus: 403,
            });
            expect(upstream).toMatchObject({ status });
            expect(isRetryableFallbackError(upstream)).toBe(status >= 500);
        },
    );

    it("maps unsupported multimodal input errors to a client error", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                {
                    error: {
                        message: "Provider returned error",
                        metadata: {
                            raw: "No endpoints found that support image input",
                        },
                    },
                },
                { status: 404, statusText: "Not Found" },
            ),
        );

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({ status: 400, upstreamStatus: 404 });
    });

    it.each([
        "Multimodal processing failed: image decode error",
        "Upstream error from DeepInfra: Tool call id was 2tpesxk_0 but must be a-z, A-Z, 0-9, with a length of 9.",
        '{"error":{"message":"Invalid or unsupported audio file."}}',
    ])("maps explicit input errors to a client error: %s", async (message) => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(
                {
                    error: {
                        message: "Provider returned error",
                        metadata: { raw: message },
                    },
                },
                { status: 500, statusText: "Internal Server Error" },
            ),
        );

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({ status: 400, upstreamStatus: 500 });
    });

    it.each(["status", "code"])(
        "maps 429 from an upstream error envelope's %s to 502",
        async (field) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json({
                    error: {
                        message: "rate limited",
                        [field]: 429,
                    },
                }),
            );

            await expect(
                genericOpenAIClient(
                    [{ role: "user", content: "hello" }],
                    { model: "provider-model" },
                    { endpoint: "https://portkey.test/chat" },
                ),
            ).rejects.toMatchObject({ status: 502, upstreamStatus: 429 });
        },
    );

    it.each([
        [200, false],
        [200, true],
        [400, false],
        [403, false],
        [500, false],
    ])(
        "returns a non-retryable 4xx for policy rejection (HTTP %s, choice error %s)",
        async (status, nested) => {
            const details = {
                code: 400,
                message: "Gemini blocked the request: PROHIBITED_CONTENT",
                metadata: { error_type: "invalid_request" },
            };
            const body = nested
                ? { choices: [{ finish_reason: "error", error: details }] }
                : { error: details };
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json(body, { status }),
            );
            const error = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ).catch((error) => error);
            expect(error).toMatchObject({
                status: 422,
                upstreamStatus: status === 200 ? 400 : status,
                details: status === 200 ? details : body,
            });
            expect(isRetryableFallbackError(error)).toBe(false);
        },
    );

    it.each([
        { status: 400, details: undefined },
        {
            status: 422,
            details: {
                message: "Gemini blocked the request: PROHIBITED_CONTENT",
            },
        },
    ])(
        "preserves embedded $status errors whose message matches Workerd",
        async ({ status, details }) => {
            const providerError = {
                message: "Network connection lost.",
                code: 400,
                ...(details === undefined ? {} : { details }),
            };
            const responseBody = JSON.stringify({ error: providerError });
            const fetcher = vi.fn(
                async () =>
                    new Response(responseBody, {
                        headers: { "content-type": "application/json" },
                    }),
            );
            const attempts: string[] = [];
            const error = await withModelFallback(
                [{ id: "primary" }, { id: "fallback" }],
                (candidate) => {
                    attempts.push(candidate.id);
                    return genericOpenAIClient(
                        [{ role: "user", content: "hello" }],
                        { model: candidate.id },
                        { endpoint: "https://portkey.test/chat", fetcher },
                    );
                },
            ).catch((error) => error);

            expect(attempts).toEqual(["primary"]);
            expect(fetcher).toHaveBeenCalledOnce();
            expect(error).toMatchObject({
                message: providerError.message,
                status,
                upstreamStatus: 400,
                details: details ?? providerError,
                responseBody,
                model: "primary",
                requestUrl: new URL("https://portkey.test/chat"),
            });
        },
    );

    it.each([401, 402, 403, 429, 503])(
        "keeps provider error.code=%s eligible for fallback",
        async (code) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json({
                    error: { code, message: "Provider unavailable" },
                }),
            );
            const error = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ).catch((error) => error);
            expect(error).toMatchObject({ upstreamStatus: code });
            expect(isRetryableFallbackError(error)).toBe(true);
        },
    );

    it.each([200, 1001])(
        "does not use non-error HTTP code %s as the response status",
        async (code) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json({ error: { code, message: "Provider failed" } }),
            );
            await expect(
                genericOpenAIClient(
                    [{ role: "user", content: "hello" }],
                    { model: "provider-model" },
                    { endpoint: "https://portkey.test/chat" },
                ),
            ).rejects.toMatchObject({ status: 502 });
        },
    );

    it("types an embedded output-limit 400 and keeps its Infra Watch label", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                error: {
                    code: 400,
                    message:
                        "azure-openai error: max_tokens must be at least 2 for this deployment.",
                },
            }),
        );
        const error = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model", max_tokens: 1 },
            { endpoint: "https://portkey.test/chat" },
        ).catch((thrown) => thrown);
        expect(error).toMatchObject({
            status: 400,
            errorCode: "output_token_limit_exceeded",
        });
        expect(isRetryableFallbackError(error)).toBe(false);
        const tracked = (() => {
            try {
                throwTextError(error);
            } catch (thrown) {
                return thrown as Error;
            }
        })();
        expect(errorCategory(tracked)).toBe("output_limit_too_low");
    });

    it.each(["code", "status"])(
        "keeps the provider throttle in an embedded completion's %s",
        async (field) => {
            const details = {
                [field]: 429,
                message: "Provider rate limited",
                metadata: { error_type: "rate_limit_exceeded" },
            };
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json({
                    choices: [
                        {
                            finish_reason: "error",
                            error: details,
                        },
                    ],
                }),
            );

            await expect(
                genericOpenAIClient(
                    [{ role: "user", content: "hello" }],
                    { model: "provider-model" },
                    { endpoint: "https://portkey.test/chat" },
                ),
            ).rejects.toMatchObject({
                status: 503,
                errorCode: "provider_rate_limit",
                upstreamStatus: 429,
                details,
            });
        },
    );

    it.each([
        ["Rate limit exceeded", 503, undefined],
        ["You exceeded your current quota", 502, undefined],
        ["Request too large", 502, undefined],
        [
            "Provider returned error",
            502,
            JSON.stringify({
                error: { message: "You exceeded your current quota" },
            }),
        ],
        ["Provider returned error", 502, "insufficient_quota"],
        ["Provider returned error", 503, "Please wait before retrying"],
    ])(
        "classifies HTTP 429 with rate limit metadata and %s as %i (raw: %s)",
        async (message, status, raw) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json(
                    {
                        error: {
                            message,
                            metadata: {
                                error_type: "rate_limit_exceeded",
                                raw,
                            },
                        },
                    },
                    { status: 429 },
                ),
            );
            const error = await genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ).catch((error) => error);
            expect(error).toMatchObject({ status, upstreamStatus: 429 });
            expect(isRetryableFallbackError(error)).toBe(true);
        },
    );

    it("leaves non-rate-limit completion errors unchanged", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                choices: [
                    {
                        finish_reason: "error",
                        error: {
                            code: 400,
                            message: "Malformed function call",
                        },
                    },
                ],
            }),
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(completion.choices?.[0]).toMatchObject({
            finish_reason: "error",
            error: { code: 400 },
        });
    });

    it.each([
        '{"error":{"message":"Failed to load image: cannot identify image file","code":400}}',
        '{"error":{"message":"Invalid or unsupported audio file.","code":400}}',
    ])(
        "maps malformed media in a successful error envelope to 400: %s",
        async (message) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
                Response.json({ error: { message } }),
            );

            await expect(
                genericOpenAIClient(
                    [{ role: "user", content: "hello" }],
                    { model: "provider-model" },
                    { endpoint: "https://portkey.test/chat" },
                ),
            ).rejects.toMatchObject({ status: 400 });
        },
    );

    it("maps invalid upstream JSON to 502 with gateway context", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            new Response("not json"),
        );

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({
            status: 502,
            requestUrl: new URL("https://portkey.test/chat"),
        });
    });

    it("normalizes choices without mutating frozen upstream objects", async () => {
        const frozenChoice = Object.freeze({
            message: { tool_calls: [{}] },
            finish_reason: "stop",
        });
        const rawBody = JSON.stringify({ choices: [frozenChoice] });
        const parse = JSON.parse;
        vi.spyOn(JSON, "parse").mockImplementation((text, reviver) =>
            text === rawBody
                ? { choices: [frozenChoice] }
                : parse(text, reviver),
        );
        const response = new Response(rawBody);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            { model: "provider-model" },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(completion.choices?.[0]?.finish_reason).toBe("tool_calls");
        expect(frozenChoice.finish_reason).toBe("stop");
    });

    it("preserves and normalizes every upstream choice and extension", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                id: "chatcmpl_multi",
                object: "chat.completion",
                provider_response_option: { trace: "kept" },
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "first" },
                        finish_reason: "stop",
                        provider_choice_option: "first-kept",
                    },
                    {
                        index: 1,
                        message: {
                            role: "assistant",
                            content: null,
                            tool_calls: [{ id: "call_1" }],
                        },
                        finish_reason: "stop",
                        provider_choice_option: "second-kept",
                    },
                ],
                usage: { completion_tokens: 5 },
            }),
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            {
                model: "provider-model",
                max_tokens: 5,
                normalizeFinishReasonAtTokenLimit: true,
            },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(completion.provider_response_option).toEqual({ trace: "kept" });
        expect(completion.choices).toHaveLength(2);
        expect(completion.choices?.[0]).toMatchObject({
            finish_reason: "length",
            provider_choice_option: "first-kept",
        });
        expect(completion.choices?.[1]).toMatchObject({
            finish_reason: "tool_calls",
            provider_choice_option: "second-kept",
        });
    });

    it("preserves non-Error transport failures as the cause", async () => {
        vi.spyOn(globalThis, "fetch").mockRejectedValueOnce("socket closed");

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model" },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({
            status: 502,
            cause: "socket closed",
            requestUrl: new URL("https://portkey.test/chat"),
        });
    });

    it("passes through successful empty completions", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                id: "chatcmpl_test",
                object: "chat.completion",
                model: "provider-model",
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "" },
                        finish_reason: "content_filter",
                    },
                ],
                usage: { prompt_tokens: 5, completion_tokens: 0 },
            }),
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "blocked prompt" }],
            { model: "provider-model" },
            { endpoint: "https://portkey.test/chat" },
        );

        expect(completion.choices?.[0]).toMatchObject({
            message: { role: "assistant", content: "" },
            finish_reason: "content_filter",
        });
        expect(completion.usage?.completion_tokens).toBe(0);
    });

    it("streams the AI SDK content-filter finish as OpenAI's content_filter", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            new Response(
                `retry: 3000\n\n: keepalive\n\ndata: ${JSON.stringify({
                    choices: [
                        {
                            index: 0,
                            delta: {},
                            finish_reason: "content-filter",
                        },
                    ],
                    usage: { prompt_tokens: 21, completion_tokens: 4 },
                })}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
            ),
        );

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "blocked prompt" }],
            {
                model: "google/gemini-2.5-flash-lite",
                stream: true,
                modelConfig: { aiSdkFinishReasons: true },
            },
            { endpoint: "https://ai-gateway.vercel.sh/v1/chat/completions" },
        );

        const text = await new Response(
            completion.responseStream as ReadableStream,
        ).text();
        expect(text).toContain('"finish_reason":"content_filter"');
        expect(text).not.toContain("content-filter");
        expect(text).toContain("retry: 3000\n\n");
        expect(text).toContain(": keepalive\n\n");
    });

    it("appends a DONE event when an upstream SSE stream omits it", async () => {
        vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
            const encoder = new TextEncoder();
            return new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(
                            encoder.encode(
                                `data: ${JSON.stringify({
                                    choices: [
                                        {
                                            index: 0,
                                            delta: { content: "ok" },
                                            finish_reason: "stop",
                                        },
                                    ],
                                })}\n\n`,
                            ),
                        );
                        controller.close();
                    },
                }),
                {
                    headers: {
                        "content-type": "text/event-stream; charset=utf-8",
                    },
                },
            );
        });

        const completion = await genericOpenAIClient(
            [{ role: "user", content: "hello" }],
            {
                model: "provider-model",
                stream: true,
            },
            {
                endpoint: "https://portkey.test/chat",
            },
        );

        const text = await new Response(
            completion.responseStream as ReadableStream,
        ).text();

        expect(text).toContain('"content":"ok"');
        expect(text).toContain("data: [DONE]\n\n");
    });

    it("rejects an empty upstream stream as a retryable failure", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null));

        await expect(
            genericOpenAIClient(
                [{ role: "user", content: "hello" }],
                { model: "provider-model", stream: true },
                { endpoint: "https://portkey.test/chat" },
            ),
        ).rejects.toMatchObject({
            status: 502,
            requestUrl: new URL("https://portkey.test/chat"),
        });
    });
});

describe("Chat Completions stream usage", () => {
    const encoder = new TextEncoder();

    it("accepts valid usage followed by the terminal DONE event", () => {
        const validator = createChatStreamUsageValidator();

        validator.feed(
            encoder.encode(
                'data: {"model":"provider-model","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\ndata: [DONE]\n',
            ),
        );

        expect(() => validator.finish()).not.toThrow();
    });

    it("rejects DONE without valid usage", () => {
        const validator = createChatStreamUsageValidator();

        expect(() =>
            validator.feed(encoder.encode("data: [DONE]\n\n")),
        ).toThrow(/omitted terminal usage/);
    });

    it("keeps early valid usage when later chunks omit it or use null", () => {
        const validator = createChatStreamUsageValidator();
        validator.feed(
            encoder.encode(
                'data: {"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\ndata: {"choices":[]}\n\ndata: {"usage":null}\n\ndata: [DONE]\n\n',
            ),
        );
        expect(() => validator.finish()).not.toThrow();
    });

    it("passes through explicit errors even alongside partial usage", () => {
        const validator = createChatStreamUsageValidator();
        validator.feed(
            encoder.encode(
                'data: {"usage":{"prompt_tokens":2},"error":{"message":"provider failed"}}\n\ndata: [DONE]\n\n',
            ),
        );
        expect(() => validator.finish()).not.toThrow();
    });

    it("rejects a stream that ends before terminal usage", () => {
        const validator = createChatStreamUsageValidator();
        validator.feed(
            encoder.encode(
                'data: {"model":"provider-model","choices":[{"delta":{"content":"ok"}}]}\n\n',
            ),
        );

        expect(() => validator.finish()).toThrow(/without terminal usage/);
    });

    it("accepts an explicit terminal error without usage", () => {
        const validator = createChatStreamUsageValidator();
        validator.feed(
            encoder.encode(
                'data: {"error":{"message":"upstream failed","code":"upstream_error"}}\n\ndata: [DONE]\n\n',
            ),
        );

        expect(() => validator.finish()).not.toThrow();
    });

    it("does not treat an error:null field as a terminal failure", () => {
        const validator = createChatStreamUsageValidator();

        expect(() =>
            validator.feed(
                encoder.encode(
                    'data: {"error":null,"choices":[{"delta":{"content":"partial"}}]}\n\ndata: [DONE]\n\n',
                ),
            ),
        ).toThrow(/omitted terminal usage/);
    });
});

it.each(["length", "stop", null, undefined])(
    "preserves provider truncation while normalizing completed tool calls (%s)",
    async (finishReason) => {
        const toolCalls = [
            {
                id: "cut",
                type: "function",
                function: { name: "Write", arguments: '{"path":' },
            },
        ];
        const completion = await genericOpenAIClient(
            [{ role: "user", content: "write" }],
            { model: "provider-model" },
            {
                endpoint: "https://provider.test/chat",
                fetcher: async () =>
                    Response.json({
                        choices: [
                            {
                                finish_reason: finishReason,
                                message: {
                                    role: "assistant",
                                    content: null,
                                    tool_calls: toolCalls,
                                },
                            },
                        ],
                        usage: {
                            prompt_tokens: 1,
                            completion_tokens: 2,
                            total_tokens: 3,
                        },
                    }),
            },
        );
        expect(completion.choices?.[0]?.finish_reason).toBe(
            finishReason === "length" ? "length" : "tool_calls",
        );
        expect(completion.choices?.[0]?.message?.tool_calls).toEqual(toolCalls);
    },
);
