import type { AgentOutputItem } from "@shared/agents/output.ts";
import { functionOutputText } from "@shared/schemas/response-function-items.ts";
import OpenAI from "openai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    handlePromptAgentResponsesRequest,
    PromptAgentResponsesRequestSchema,
} from "../../../src/text/agents/responses.ts";
import type { PromptAgentRuntime } from "../../../src/text/agents/runtime.ts";
import {
    responsesToChatCompletion,
    responsesToChatStream,
} from "../../../src/text/responses/chatResponse.ts";

type PromptAgentRequest = {
    messages?: unknown[];
    stream?: boolean;
    tools?: unknown[];
};

const BASE_RUNTIME: PromptAgentRuntime = {
    config: {
        systemPrompt: "You are a test agent.",
        baseModel: "openai",
        mcpServers: [],
    },
    apiKey: "sk_test",
    genBaseUrl: "https://gen.test.example",
    fetcher: (input, init) => globalThis.fetch(input, init),
};
const POLLINATIONS_MCP_PROXY_URL = `${BASE_RUNTIME.genBaseUrl}/mcp/pollinations`;
const EXA_MCP_PROXY_URL = `${BASE_RUNTIME.genBaseUrl}/mcp/exa`;

async function runAgent(
    body: PromptAgentRequest,
    runtime: PromptAgentRuntime = BASE_RUNTIME,
): Promise<Response> {
    return handlePromptAgentResponsesRequest(
        PromptAgentResponsesRequestSchema.parse({
            model: "00000000-0000-4000-8000-000000000001",
            input: body.messages ?? [],
            stream: body.stream ?? false,
            tools: body.tools,
        }),
        new AbortController().signal,
        runtime,
    );
}

function responseOutputText(body: unknown): string {
    return (
        body as {
            output: { type: string; content?: { text: string }[] }[];
        }
    ).output
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content ?? [])
        .map((part) => part.text)
        .join("");
}

function chatOutputText(body: unknown): string {
    const completion = responsesToChatCompletion(
        body,
        "test-agent",
        new URL("https://gen.test/v1/responses"),
    );
    const content = completion.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("Missing Chat content");
    expect(completion.choices?.[0]?.message?.tool_calls).toBeUndefined();
    expect(completion.choices?.[0]?.finish_reason).not.toBe("tool_calls");
    return content;
}

function responseStreamEvents(body: string): Record<string, unknown>[] {
    return body
        .split("\n\n")
        .map((block) =>
            block.split("\n").find((line) => line.startsWith("data: ")),
        )
        .filter(
            (line): line is string => Boolean(line) && line !== "data: [DONE]",
        )
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

describe("prompt-agent runtime", () => {
    beforeEach(() => {
        vi.unstubAllGlobals();
    });

    it("propagates base-model HTTP errors", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json(
                    { error: { message: "Insufficient balance" } },
                    { status: 402 },
                ),
            ),
        );

        const response = await runAgent({
            messages: [{ role: "user", content: "hello" }],
        });

        expect(response.status).toBe(402);
        await expect(response.json()).resolves.toMatchObject({
            error: { message: "Insufficient balance" },
        });
    });

    it("names the MCP server that failed to load", async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
            String(input) === EXA_MCP_PROXY_URL
                ? new Response("unavailable", { status: 503 })
                : Response.json({ error: "unexpected model call" }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await runAgent(
            { messages: [{ role: "user", content: "hello" }] },
            {
                ...BASE_RUNTIME,
                config: { ...BASE_RUNTIME.config, mcpServers: ["exa"] },
            },
        );

        expect(response.status).toBe(502);
        const body = (await response.json()) as { error: { message: string } };
        expect(body.error.message).toMatch(/^MCP server exa failed: /);
        expect(
            fetchMock.mock.calls.every(
                ([input]) => String(input) === EXA_MCP_PROXY_URL,
            ),
        ).toBe(true);
    });

    it("runs the MCP tool loop and reuses the negotiated session", async () => {
        const mcpRequests: Request[] = [];
        let modelCalls = 0;
        const fetchMock = vi.fn(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);
                const url = new URL(request.url);
                if (request.url === EXA_MCP_PROXY_URL) {
                    mcpRequests.push(request.clone() as unknown as Request);
                    if (request.method === "GET") {
                        return new Response(null, { status: 405 });
                    }
                    if (request.method === "DELETE") {
                        return new Response(null, { status: 200 });
                    }
                    const body = (await request.json()) as {
                        id?: string;
                        method: string;
                    };
                    if (body.method === "initialize") {
                        return Response.json(
                            {
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    protocolVersion: "2025-06-18",
                                    capabilities: { tools: {} },
                                    serverInfo: {
                                        name: "test-mcp",
                                        version: "1.0.0",
                                    },
                                },
                            },
                            { headers: { "Mcp-Session-Id": "session-1" } },
                        );
                    }
                    if (body.method === "notifications/initialized") {
                        return new Response(null, { status: 202 });
                    }
                    if (body.method === "tools/list") {
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                tools: [
                                    {
                                        name: "listModels",
                                        inputSchema: { type: "object" },
                                    },
                                ],
                            },
                        });
                    }
                    return Response.json({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: { content: [{ type: "text", text: "found" }] },
                    });
                }

                modelCalls++;
                // Base-model calls go to the injected gateway (the minted key
                // is only valid there), never the hardcoded production origin.
                expect(url.origin).toBe("https://gen.test.example");
                if (modelCalls === 1) {
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: "checking ",
                                    tool_calls: [
                                        {
                                            id: "c1",
                                            function: {
                                                name: "mcp__exa__listModels",
                                                arguments: "{}",
                                            },
                                        },
                                    ],
                                },
                            },
                        ],
                        usage: {
                            prompt_tokens: 10,
                            completion_tokens: 5,
                            total_tokens: 15,
                        },
                    });
                }
                return Response.json({
                    choices: [
                        { message: { role: "assistant", content: "done" } },
                    ],
                    usage: {
                        prompt_tokens: 4,
                        completion_tokens: 2,
                        total_tokens: 6,
                    },
                });
            },
        );
        vi.stubGlobal("fetch", fetchMock);

        const res = await runAgent(
            { messages: [{ role: "user", content: "hi" }] },
            {
                ...BASE_RUNTIME,
                config: {
                    ...BASE_RUNTIME.config,
                    mcpServers: ["exa"],
                },
            },
        );

        const responseText = await res.text();
        expect(res.status, responseText).toBe(200);
        const json = JSON.parse(responseText) as {
            output: AgentOutputItem[];
            status: string;
            usage: {
                input_tokens: number;
                tool_call_counts: Record<string, number>;
            };
        };
        expect(responseOutputText(json)).toBe("checking done");
        expect(json.output.map((item) => item.type)).toEqual([
            "message",
            "function_call",
            "function_call_output",
            "message",
        ]);
        expect(json.output[1]).toEqual({
            id: expect.stringMatching(/^fc_/),
            type: "function_call",
            call_id: "c1",
            name: "mcp__exa__listModels",
            arguments: "{}",
            status: "completed",
        });
        expect(json.output[2]).toEqual({
            id: expect.stringMatching(/^fco_/),
            type: "function_call_output",
            call_id: "c1",
            status: "completed",
            output: [
                {
                    type: "input_text",
                    text: JSON.stringify({
                        content: [{ type: "text", text: "found" }],
                    }),
                },
            ],
        });
        expect(chatOutputText(json)).toBe(
            "checking \n\n" +
                '<details type="tool_calls" done="true" id="c1" name="listModels" arguments="{}">\n' +
                "<summary>Tool Executed</summary>\n" +
                "found\n" +
                "</details>\n\n" +
                "done",
        );
        expect(json.status).toBe("completed");
        expect(json.usage.tool_call_counts).toEqual({ mcp_call: 1 });
        // Usage from both model rounds is summed into the total.
        expect(json.usage.input_tokens).toBe(14);
        expect(modelCalls).toBe(2);
        expect(
            mcpRequests
                .filter((request) => request.method === "DELETE")
                .map((request) => request.headers.get("Mcp-Session-Id")),
        ).toEqual(["session-1"]);
        const mcpPosts = mcpRequests.filter(
            (request) => request.method === "POST",
        );
        const bodies = await Promise.all(
            mcpPosts.map(
                (request) =>
                    request.json() as Promise<{
                        id?: number;
                        method: string;
                    }>,
            ),
        );
        expect(bodies.map((body) => body.method)).toEqual([
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call",
        ]);
        expect(bodies[1].id).toBeUndefined();
        expect(bodies.filter((body) => body.id !== undefined).length).toBe(3);
        expect(mcpPosts[0].headers.get("Mcp-Session-Id")).toBeNull();
        for (const request of mcpPosts.slice(1)) {
            expect(request.headers.get("Mcp-Session-Id")).toBe("session-1");
            expect(request.headers.get("MCP-Protocol-Version")).toBe(
                "2025-06-18",
            );
        }
        for (const request of mcpRequests) {
            expect(request.headers.get("Authorization")).toBe(
                `Bearer ${BASE_RUNTIME.apiKey}`,
            );
        }
    });

    it.each([false, true])(
        "hands caller tools back after executing MCP tools and resumes with their results, stream:%s",
        async (stream) => {
            let modelCalls = 0;
            let mcpCalls = 0;
            const tools = [
                {
                    type: "function",
                    name: "read_file",
                    description: "Read a file in the caller's workspace",
                    strict: true,
                    parameters: {
                        type: "object",
                        properties: { path: { type: "string" } },
                        required: ["path"],
                        additionalProperties: false,
                    },
                },
            ];
            vi.stubGlobal(
                "fetch",
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                        if (request.method === "GET")
                            return new Response(null, { status: 405 });
                        if (request.method === "DELETE")
                            return new Response(null, { status: 200 });
                        const body = (await request.json()) as {
                            id?: string;
                            method: string;
                        };
                        if (body.method === "notifications/initialized")
                            return new Response(null, { status: 202 });
                        if (body.method === "tools/call") mcpCalls++;
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result:
                                body.method === "initialize"
                                    ? {
                                          protocolVersion: "2025-06-18",
                                          capabilities: { tools: {} },
                                          serverInfo: {
                                              name: "test-mcp",
                                              version: "1.0.0",
                                          },
                                      }
                                    : body.method === "tools/list"
                                      ? {
                                            tools: [
                                                {
                                                    name: "listModels",
                                                    inputSchema: {
                                                        type: "object",
                                                    },
                                                },
                                            ],
                                        }
                                      : {
                                            content: [
                                                { type: "text", text: "found" },
                                            ],
                                        },
                        });
                    }
                    modelCalls++;
                    const body = (await request.json()) as {
                        tools: { function: { name: string } }[];
                        messages: unknown[];
                    };
                    expect(
                        body.tools.map((tool) => tool.function.name).sort(),
                    ).toEqual(["mcp__pollinations__listModels", "read_file"]);
                    const { type, ...definition } = tools[0];
                    expect(body.tools).toContainEqual({
                        type,
                        function: definition,
                    });
                    if (modelCalls === 2) {
                        expect(body.messages).toEqual(
                            expect.arrayContaining([
                                expect.objectContaining({
                                    role: "tool",
                                    tool_call_id: "mcp-call",
                                    content: expect.stringContaining("found"),
                                }),
                                expect.objectContaining({
                                    role: "tool",
                                    tool_call_id: "caller-call",
                                    content: "plain text file contents",
                                }),
                            ]),
                        );
                    }
                    const message = {
                        role: "assistant",
                        content:
                            modelCalls === 1
                                ? null
                                : "Read the file and models.",
                        ...(modelCalls === 1
                            ? {
                                  tool_calls: [
                                      {
                                          index: 0,
                                          id: "mcp-call",
                                          type: "function",
                                          function: {
                                              name: "mcp__pollinations__listModels",
                                              arguments: "{}",
                                          },
                                      },
                                      {
                                          index: 1,
                                          id: "caller-call",
                                          type: "function",
                                          function: {
                                              name: "read_file",
                                              arguments: '{"path":"README.md"}',
                                          },
                                      },
                                  ],
                              }
                            : {}),
                    };
                    const finishReason =
                        modelCalls === 1 ? "tool_calls" : "stop";
                    const usage = {
                        prompt_tokens: 3,
                        completion_tokens: 2,
                        total_tokens: 5,
                    };
                    if (!stream)
                        return Response.json({
                            choices: [{ message, finish_reason: finishReason }],
                            usage,
                        });
                    return new Response(
                        `${[
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: message,
                                        finish_reason: null,
                                    },
                                ],
                            },
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: {},
                                        finish_reason: finishReason,
                                    },
                                ],
                                usage,
                            },
                        ]
                            .map(
                                (event) => `data: ${JSON.stringify(event)}\n\n`,
                            )
                            .join("")}data: [DONE]\n\n`,
                        { headers: { "content-type": "text/event-stream" } },
                    );
                },
            );
            const runtime: PromptAgentRuntime = {
                ...BASE_RUNTIME,
                config: {
                    ...BASE_RUNTIME.config,
                    mcpServers: ["pollinations"],
                },
            };
            const readResult = async (response: Response) => {
                expect(response.status).toBe(200);
                if (!stream)
                    return response.json() as Promise<{
                        output: AgentOutputItem[];
                        status: string;
                        usage: { tool_call_counts: Record<string, number> };
                    }>;
                const events = responseStreamEvents(await response.text());
                expect(
                    events.some(
                        (event) =>
                            event.type === "response.failed" ||
                            event.type === "error",
                    ),
                ).toBe(false);
                return events.find(
                    (event) => event.type === "response.completed",
                )?.response as {
                    output: AgentOutputItem[];
                    status: string;
                    usage: { tool_call_counts: Record<string, number> };
                };
            };
            const messages = [
                { role: "user", content: "Read my README and list models." },
            ];
            const response = await runAgent(
                { messages, tools, stream },
                runtime,
            );
            const chatSource = stream ? response.clone().body : null;
            const result = await readResult(response);
            expect(modelCalls).toBe(1);
            expect(mcpCalls).toBe(1);
            expect(result.status).toBe("completed");
            expect(result).toMatchObject({ tools });
            expect(result.usage.tool_call_counts).toEqual({ mcp_call: 1 });
            expect(
                result.output.filter((item) => item.type === "function_call"),
            ).toHaveLength(2);
            expect(
                result.output.filter(
                    (item) => item.type === "function_call_output",
                ),
            ).toEqual([expect.objectContaining({ call_id: "mcp-call" })]);
            const chat = responsesToChatCompletion(
                result,
                "test-agent",
                new URL("https://gen.test/v1/responses"),
            );
            expect(chat.choices?.[0]).toMatchObject({
                finish_reason: "tool_calls",
                message: {
                    tool_calls: [
                        {
                            id: "caller-call",
                            type: "function",
                            function: {
                                name: "read_file",
                                arguments: '{"path":"README.md"}',
                            },
                        },
                    ],
                },
            });
            if (chatSource) {
                const chunks = responseStreamEvents(
                    await new Response(
                        responsesToChatStream(chatSource, "test-agent"),
                    ).text(),
                ) as unknown as OpenAI.Chat.Completions.ChatCompletionChunk[];
                const calls = chunks.flatMap((chunk) =>
                    chunk.choices.flatMap(
                        (choice) => choice.delta.tool_calls ?? [],
                    ),
                );
                expect(
                    calls.map((call) => call.function?.name).filter(Boolean),
                ).toEqual(["read_file"]);
                expect(calls.map((call) => call.id).filter(Boolean)).toEqual([
                    "caller-call",
                ]);
                expect(
                    calls
                        .map((call) => call.function?.arguments ?? "")
                        .join(""),
                ).toBe('{"path":"README.md"}');
                expect(
                    chunks
                        .flatMap((chunk) => chunk.choices)
                        .some(
                            (choice) => choice.finish_reason === "tool_calls",
                        ),
                ).toBe(true);
            }
            const resumed = await readResult(
                await runAgent(
                    {
                        messages: [
                            ...messages,
                            ...result.output,
                            {
                                type: "function_call_output",
                                call_id: "caller-call",
                                output: "plain text file contents",
                            },
                        ],
                        tools,
                        stream,
                    },
                    runtime,
                ),
            );
            expect(responseOutputText(resumed)).toBe(
                "Read the file and models.",
            );
            expect(resumed.usage.tool_call_counts).toEqual({});
            expect(modelCalls).toBe(2);
            expect(mcpCalls).toBe(1);
        },
    );

    it.each([
        { stream: false, fail: false },
        { stream: true, fail: false },
        { stream: true, fail: true },
        { stream: false, fail: false, handoff: true },
        { stream: true, fail: false, handoff: true },
    ])(
        "preserves the step limit and session cleanup: $stream/$fail/$handoff",
        async ({ stream, fail, handoff }) => {
            let modelCalls = 0;
            let toolCalls = 0;
            const closedSessions: (string | null)[] = [];
            vi.stubGlobal(
                "fetch",
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (request.url === EXA_MCP_PROXY_URL) {
                        if (request.method === "GET")
                            return new Response(null, { status: 405 });
                        if (request.method === "DELETE") {
                            closedSessions.push(
                                request.headers.get("Mcp-Session-Id"),
                            );
                            return new Response(null, { status: 200 });
                        }
                        const body = (await request.json()) as {
                            id?: number;
                            method: string;
                        };
                        if (body.method === "initialize") {
                            return Response.json(
                                {
                                    jsonrpc: "2.0",
                                    id: body.id,
                                    result: {
                                        protocolVersion: "2025-06-18",
                                        capabilities: { tools: {} },
                                        serverInfo: {
                                            name: "test-mcp",
                                            version: "1.0.0",
                                        },
                                    },
                                },
                                {
                                    headers: {
                                        "Mcp-Session-Id": "loop-session",
                                    },
                                },
                            );
                        }
                        if (body.method === "notifications/initialized")
                            return new Response(null, { status: 202 });
                        if (body.method === "tools/list")
                            return Response.json({
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    tools: [
                                        {
                                            name: "echo",
                                            inputSchema: { type: "object" },
                                        },
                                    ],
                                },
                            });
                        expect(body.method).toBe("tools/call");
                        toolCalls++;
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: { content: [{ type: "text", text: "ok" }] },
                        });
                    }
                    modelCalls++;
                    if (fail && modelCalls === 2) {
                        return new Response(
                            new ReadableStream({
                                start(controller) {
                                    controller.error(
                                        new Error("Upstream failed"),
                                    );
                                },
                            }),
                            {
                                headers: {
                                    "content-type": "text/event-stream",
                                },
                            },
                        );
                    }
                    const message = {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                            {
                                index: 0,
                                id: `call-${modelCalls}`,
                                type: "function",
                                function: {
                                    name:
                                        handoff && modelCalls === 24
                                            ? "read_file"
                                            : "mcp__exa__echo",
                                    arguments: "{}",
                                },
                            },
                        ],
                    };
                    const usage = {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    };
                    if (!stream)
                        return Response.json({
                            choices: [
                                {
                                    index: 0,
                                    message,
                                    finish_reason: "tool_calls",
                                },
                            ],
                            usage,
                        });
                    return new Response(
                        `${[
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: message,
                                        finish_reason: null,
                                    },
                                ],
                            },
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: {},
                                        finish_reason: "tool_calls",
                                    },
                                ],
                                usage,
                            },
                        ]
                            .map(
                                (chunk) => `data: ${JSON.stringify(chunk)}\n\n`,
                            )
                            .join("")}data: [DONE]\n\n`,
                        {
                            headers: { "content-type": "text/event-stream" },
                        },
                    );
                },
            );
            const response = await runAgent(
                {
                    messages: [{ role: "user", content: "Keep using tools" }],
                    stream,
                    tools: handoff
                        ? [
                              {
                                  type: "function",
                                  name: "read_file",
                                  parameters: { type: "object" },
                              },
                          ]
                        : undefined,
                },
                {
                    ...BASE_RUNTIME,
                    config: { ...BASE_RUNTIME.config, mcpServers: ["exa"] },
                },
            );
            expect(response.status).toBe(200);
            const body = stream
                ? responseStreamEvents(await response.text()).find(
                      (event) =>
                          event.type ===
                          (fail
                              ? "response.failed"
                              : handoff
                                ? "response.completed"
                                : "response.incomplete"),
                  )?.response
                : await response.json();
            expect(closedSessions).toEqual(["loop-session"]);
            if (fail) {
                expect(modelCalls).toBe(2);
                expect(toolCalls).toBe(1);
                expect(body).toMatchObject({
                    status: "failed",
                    error: { message: "Upstream failed" },
                });
            } else if (handoff) {
                expect(modelCalls).toBe(24);
                expect(toolCalls).toBe(23);
                expect(body).toMatchObject({
                    status: "completed",
                    usage: { tool_call_counts: { mcp_call: 23 } },
                    output: expect.arrayContaining([
                        expect.objectContaining({
                            type: "function_call",
                            call_id: "call-24",
                            name: "read_file",
                        }),
                    ]),
                });
                expect(responseOutputText(body)).toBe("");
            } else {
                expect(modelCalls).toBe(24);
                expect(toolCalls).toBe(24);
                expect(body).toMatchObject({
                    status: "incomplete",
                    incomplete_details: { reason: "max_output_tokens" },
                    usage: {
                        input_tokens: 24,
                        output_tokens: 24,
                        total_tokens: 48,
                        tool_call_counts: { mcp_call: 24 },
                    },
                });
                expect(responseOutputText(body)).toBe(
                    "\n\nThe agent reached its maximum number of tool-use steps without a final answer.",
                );
            }
        },
    );

    it("limits the number of MCP tool executions per request", async () => {
        let modelCalls = 0;
        let mcpToolCalls = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const request = new Request(input, init);
                if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                    if (request.method === "DELETE") {
                        return new Response(null, { status: 200 });
                    }
                    const body = (await request.json()) as {
                        id?: string;
                        method: string;
                    };
                    if (body.method === "initialize") {
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                protocolVersion: "2025-06-18",
                                capabilities: { tools: {} },
                                serverInfo: { name: "test", version: "1" },
                            },
                        });
                    }
                    if (body.method === "notifications/initialized") {
                        return new Response(null, { status: 202 });
                    }
                    if (body.method === "tools/list") {
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                tools: [
                                    {
                                        name: "listModels",
                                        inputSchema: { type: "object" },
                                    },
                                ],
                            },
                        });
                    }
                    mcpToolCalls += 1;
                    return Response.json({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: {
                            content: [{ type: "text", text: "found" }],
                        },
                    });
                }

                modelCalls += 1;
                if (modelCalls === 1) {
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: "",
                                    tool_calls: Array.from(
                                        { length: 49 },
                                        (_, index) => ({
                                            id: `call-${index}`,
                                            type: "function",
                                            function: {
                                                name: "mcp__pollinations__listModels",
                                                arguments: "{}",
                                            },
                                        }),
                                    ),
                                },
                                finish_reason: "tool_calls",
                            },
                        ],
                        usage: {
                            prompt_tokens: 1,
                            completion_tokens: 1,
                            total_tokens: 2,
                        },
                    });
                }
                return Response.json({
                    choices: [
                        { message: { role: "assistant", content: "done" } },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                });
            }),
        );

        const response = await runAgent(
            { messages: [{ role: "user", content: "look up everything" }] },
            {
                ...BASE_RUNTIME,
                config: {
                    ...BASE_RUNTIME.config,
                    mcpServers: ["pollinations"],
                },
            },
        );
        const body = (await response.json()) as {
            usage: { tool_call_counts: { mcp_call: number } };
        };
        expect(response.status).toBe(200);
        expect(mcpToolCalls).toBe(48);
        expect(body.usage.tool_call_counts.mcp_call).toBe(48);
    });

    it.each([false, true])(
        "fails when a selected MCP cannot initialize, stream:%s",
        async (stream) => {
            let modelCalls = 0;
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                        return new Response("Selected MCP is unavailable", {
                            status: 503,
                        });
                    }
                    modelCalls++;
                    return Response.json({
                        choices: [
                            {
                                message: {
                                    role: "assistant",
                                    content: "still here",
                                },
                            },
                        ],
                        usage: {
                            prompt_tokens: 3,
                            completion_tokens: 2,
                            total_tokens: 5,
                        },
                    });
                }),
            );

            const res = await runAgent(
                { messages: [{ role: "user", content: "hi" }], stream },
                {
                    ...BASE_RUNTIME,
                    config: {
                        ...BASE_RUNTIME.config,
                        mcpServers: ["pollinations"],
                    },
                },
            );

            const text = await res.text();
            expect(modelCalls).toBe(0);
            if (stream) {
                expect(res.status).toBe(200);
                const events = responseStreamEvents(text);
                expect(
                    events.find((event) => event.type === "response.failed"),
                ).toMatchObject({
                    response: {
                        status: "failed",
                        error: {
                            code: "agent_error",
                            message: expect.stringContaining(
                                "Selected MCP is unavailable",
                            ),
                        },
                        output: [],
                        usage: null,
                    },
                });
                expect(
                    events.some((event) => event.type === "response.completed"),
                ).toBe(false);
                expect(text).toContain("data: [DONE]");
            } else {
                expect(res.status, text).toBe(502);
                expect(JSON.parse(text)).toMatchObject({
                    error: {
                        code: "agent_error",
                        message: expect.stringContaining(
                            "Selected MCP is unavailable",
                        ),
                    },
                });
            }
        },
    );

    it.each([false, true])(
        "closes MCP sessions when tool listing fails, late sibling:%s",
        async (withSibling) => {
            const closedSessions: (string | null)[] = [];
            let releaseSibling: () => void;
            const failedClientClosed = new Promise<void>((resolve) => {
                releaseSibling = resolve;
            });
            let modelCalls = 0;
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (
                        ![
                            POLLINATIONS_MCP_PROXY_URL,
                            EXA_MCP_PROXY_URL,
                        ].includes(request.url)
                    ) {
                        modelCalls++;
                        throw new Error(
                            "The base model must not run with missing tools",
                        );
                    }
                    if (request.method === "GET")
                        return new Response(null, { status: 405 });
                    if (request.method === "DELETE") {
                        closedSessions.push(
                            request.headers.get("Mcp-Session-Id"),
                        );
                        if (request.url === POLLINATIONS_MCP_PROXY_URL)
                            releaseSibling();
                        return new Response(null, { status: 200 });
                    }
                    const body = (await request.json()) as {
                        id?: number;
                        method: string;
                    };
                    if (body.method === "initialize") {
                        if (request.url === EXA_MCP_PROXY_URL) {
                            // Open the sibling session only after the failed client's cleanup.
                            await failedClientClosed;
                        }
                        return Response.json(
                            {
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    protocolVersion: "2025-06-18",
                                    capabilities: { tools: {} },
                                    serverInfo: {
                                        name: "test-mcp",
                                        version: "1.0.0",
                                    },
                                },
                            },
                            {
                                headers: {
                                    "Mcp-Session-Id":
                                        request.url ===
                                        POLLINATIONS_MCP_PROXY_URL
                                            ? "failed-session"
                                            : "sibling-session",
                                },
                            },
                        );
                    }
                    if (body.method === "notifications/initialized")
                        return new Response(null, { status: 202 });
                    if (body.method === "tools/list") {
                        if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                            return new Response("Tool catalog unavailable", {
                                status: 503,
                            });
                        }
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: { tools: [] },
                        });
                    }
                    throw new Error(`Unexpected MCP method: ${body.method}`);
                }),
            );

            const response = await runAgent(
                { messages: [{ role: "user", content: "hi" }] },
                {
                    ...BASE_RUNTIME,
                    config: {
                        ...BASE_RUNTIME.config,
                        mcpServers: withSibling
                            ? ["pollinations", "exa"]
                            : ["pollinations"],
                    },
                },
            );

            expect(response.status).toBe(502);
            await expect(response.json()).resolves.toMatchObject({
                error: {
                    message: expect.stringContaining(
                        "Tool catalog unavailable",
                    ),
                },
            });
            expect(modelCalls).toBe(0);
            expect(closedSessions).toEqual(
                withSibling
                    ? ["failed-session", "sibling-session"]
                    : ["failed-session"],
            );
        },
    );

    it("passes the caller token and exposes the Pollinations MCP tools", async () => {
        const mcpRequests: Request[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async function (
                this: unknown,
                input: RequestInfo | URL,
                init?: RequestInit,
            ) {
                const request = new Request(input, init);
                if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                    expect(this).toBe(globalThis);
                    mcpRequests.push(request.clone() as unknown as Request);
                    const body = (await request.json()) as {
                        id?: string;
                        method: string;
                    };
                    if (body.method === "initialize") {
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                protocolVersion: "2025-06-18",
                                capabilities: { tools: {} },
                                serverInfo: {
                                    name: "pollinations",
                                    version: "1.0.0",
                                },
                            },
                        });
                    }
                    if (body.method === "notifications/initialized") {
                        return new Response(null, { status: 202 });
                    }
                    return Response.json({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: {
                            tools: [
                                {
                                    name: "generateImage",
                                    inputSchema: { type: "object" },
                                },
                                {
                                    name: "getBalance",
                                    inputSchema: { type: "object" },
                                },
                                {
                                    name: "getUsage",
                                    inputSchema: { type: "object" },
                                },
                            ],
                        },
                    });
                }

                const body = (await request.json()) as {
                    tools: { function: { name: string } }[];
                };
                expect(body.tools.map((tool) => tool.function.name)).toEqual([
                    "mcp__pollinations__generateImage",
                    "mcp__pollinations__getBalance",
                    "mcp__pollinations__getUsage",
                ]);
                return Response.json({
                    choices: [
                        { message: { role: "assistant", content: "done" } },
                    ],
                    usage: {
                        prompt_tokens: 1,
                        completion_tokens: 1,
                        total_tokens: 2,
                    },
                });
            }),
        );

        const response = await runAgent(
            { messages: [{ role: "user", content: "draw a bee" }] },
            {
                ...BASE_RUNTIME,
                config: {
                    ...BASE_RUNTIME.config,
                    mcpServers: ["pollinations"],
                },
            },
        );

        expect(response.status).toBe(200);
        expect(mcpRequests.length).toBeGreaterThan(0);
        for (const request of mcpRequests) {
            expect(request.headers.get("Authorization")).toBe(
                `Bearer ${BASE_RUNTIME.apiKey}`,
            );
        }
    });

    it.each([
        { stream: false, finishAfterImage: false, retryImage: false },
        { stream: true, finishAfterImage: false, retryImage: false },
        { stream: false, finishAfterImage: true, retryImage: false },
        { stream: true, finishAfterImage: true, retryImage: false },
        { stream: false, finishAfterImage: true, retryImage: true },
    ])(
        "returns generated image links (stream: $stream, finish after image: $finishAfterImage, retry image: $retryImage)",
        async ({ stream, finishAfterImage, retryImage }) => {
            let modelCalls = 0;
            let toolCalls = 0;
            const caption = "The desk was mine.";
            const modelResponse = (
                message: Record<string, unknown>,
                finishReason: "stop" | "tool_calls",
            ) => {
                const usage = {
                    prompt_tokens: 2,
                    completion_tokens: 1,
                    total_tokens: 3,
                };
                if (!stream) {
                    return Response.json({
                        choices: [
                            {
                                message,
                                finish_reason: finishReason,
                            },
                        ],
                        usage,
                    });
                }
                return new Response(
                    `${[
                        {
                            choices: [
                                {
                                    index: 0,
                                    delta: message,
                                    finish_reason: null,
                                },
                            ],
                        },
                        {
                            choices: [
                                {
                                    index: 0,
                                    delta: {},
                                    finish_reason: finishReason,
                                },
                            ],
                            usage,
                        },
                    ]
                        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                        .join("")}data: [DONE]\n\n`,
                    { headers: { "content-type": "text/event-stream" } },
                );
            };
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                        if (request.method === "GET") {
                            return new Response(null, { status: 405 });
                        }
                        if (request.method === "DELETE") {
                            return new Response(null, { status: 200 });
                        }
                        const body = (await request.json()) as {
                            id?: string;
                            method: string;
                            params?: {
                                arguments?: Record<string, unknown>;
                            };
                        };
                        if (body.method === "initialize") {
                            return Response.json({
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    protocolVersion: "2025-06-18",
                                    capabilities: { tools: {} },
                                    serverInfo: {
                                        name: "pollinations",
                                        version: "1.0.0",
                                    },
                                },
                            });
                        }
                        if (body.method === "notifications/initialized") {
                            return new Response(null, { status: 202 });
                        }
                        if (body.method === "tools/list") {
                            return Response.json({
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    tools: [
                                        {
                                            name: "generateImage",
                                            inputSchema: { type: "object" },
                                        },
                                    ],
                                },
                            });
                        }
                        expect(body.params?.arguments).toMatchObject({
                            prompt: "a pirate",
                        });
                        expect(body.method).toBe("tools/call");
                        toolCalls++;
                        if (retryImage && toolCalls === 1) {
                            return Response.json({
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    isError: true,
                                    content: [
                                        {
                                            type: "text",
                                            text: "Image generation failed",
                                        },
                                    ],
                                },
                            });
                        }
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                content: [
                                    {
                                        type: "image",
                                        data: "U0hPVUxEX05PVF9SRUFDSF9NT0RFTA==",
                                        mimeType: "image/png",
                                    },
                                    {
                                        type: "resource_link",
                                        uri: "https://images.example/pirate.png",
                                        name: "Generated image",
                                    },
                                    {
                                        type: "text",
                                        text: '{"data":[{"url":"https://images.example/pirate.png"}]}',
                                    },
                                ],
                            },
                        });
                    }

                    modelCalls++;
                    if (finishAfterImage && modelCalls > (retryImage ? 2 : 1)) {
                        return Response.json(
                            { error: { message: "Empty model response" } },
                            { status: 502 },
                        );
                    }
                    const body = (await request.json()) as {
                        messages: { role: string; content: string }[];
                    };
                    if (modelCalls === 2) {
                        const toolMessage = body.messages.find(
                            (message) => message.role === "tool",
                        );
                        expect(toolMessage?.content).toContain(
                            retryImage
                                ? "Image generation failed"
                                : "https://images.example/pirate.png",
                        );
                        expect(JSON.stringify(toolMessage)).not.toContain(
                            "U0hPVUxEX05PVF9SRUFDSF9NT0RFTA==",
                        );
                    }
                    if (modelCalls === 1 || retryImage) {
                        return modelResponse(
                            {
                                role: "assistant",
                                content:
                                    finishAfterImage && modelCalls === 1
                                        ? caption
                                        : "",
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: `c${modelCalls}`,
                                        type: "function",
                                        function: {
                                            name: "mcp__pollinations__generateImage",
                                            arguments: '{"prompt":"a pirate"}',
                                        },
                                    },
                                ],
                            },
                            "tool_calls",
                        );
                    }
                    return modelResponse(
                        {
                            role: "assistant",
                            content: "Finished",
                        },
                        "stop",
                    );
                }),
            );

            const response = await runAgent(
                {
                    messages: [{ role: "user", content: "draw a pirate" }],
                    stream,
                },
                {
                    ...BASE_RUNTIME,
                    finishAfterImage,
                    config: {
                        ...BASE_RUNTIME.config,
                        mcpServers: ["pollinations"],
                    },
                },
            );
            expect(response.status).toBe(200);

            if (finishAfterImage) {
                const body = stream
                    ? responseStreamEvents(await response.text()).at(-1)
                          ?.response
                    : await response.json();
                expect(body).toMatchObject({
                    status: "completed",
                    usage: {
                        total_tokens: retryImage ? 6 : 3,
                        tool_call_counts: { mcp_call: retryImage ? 2 : 1 },
                    },
                });
                expect(responseOutputText(body)).toBe(caption);
                const content = chatOutputText(body);
                expect(content).toContain(
                    "![Generated image](<https://images.example/pirate.png>)",
                );
                expect(modelCalls).toBe(retryImage ? 2 : 1);
                expect(toolCalls).toBe(retryImage ? 2 : 1);
                return;
            }

            let content: string;
            let body: unknown;
            if (stream) {
                const sdkResponse = response.clone();
                const sdk = new OpenAI({
                    apiKey: "test",
                    fetch: async () => sdkResponse,
                });
                const aggregated = sdk.responses
                    .stream({
                        model: "test-agent",
                        input: "draw a pirate",
                        store: false,
                    })
                    .finalResponse();
                const source = response.clone().body;
                if (!source) throw new Error("Missing response stream");
                const chatStream = responsesToChatStream(source, "test-agent");
                const events = responseStreamEvents(await response.text());
                expect(events.map((event) => event.sequence_number)).toEqual(
                    events.map((_, index) => index),
                );
                expect(events.map((event) => event.type)).toEqual([
                    "response.created",
                    "response.output_item.added",
                    "response.function_call_arguments.delta",
                    "response.function_call_arguments.done",
                    "response.output_item.done",
                    "response.output_item.added",
                    "response.output_item.done",
                    "response.output_item.added",
                    "response.content_part.added",
                    "response.output_text.delta",
                    "response.output_text.done",
                    "response.content_part.done",
                    "response.output_item.done",
                    "response.completed",
                ]);
                body = events.at(-1)?.response;
                // The SDK also adds parsed/parsed_arguments metadata.
                expect((await aggregated).output).toMatchObject(
                    (body as { output: unknown[] }).output,
                );
                const output = (body as { output: AgentOutputItem[] }).output;
                expect(
                    events
                        .filter(
                            (event) =>
                                event.type === "response.output_item.done",
                        )
                        .map((event) => ({
                            output_index: event.output_index,
                            item: event.item,
                        })),
                ).toEqual(
                    output.map((item, output_index) => ({
                        output_index,
                        item,
                    })),
                );
                expect(events[1]).toMatchObject({
                    output_index: 0,
                    item: {
                        ...output[0],
                        arguments: "",
                        status: "in_progress",
                    },
                });
                expect(events[2]).toMatchObject({
                    item_id: output[0].id,
                    output_index: 0,
                    delta: '{"prompt":"a pirate"}',
                });
                expect(events[3]).toMatchObject({
                    item_id: output[0].id,
                    output_index: 0,
                    arguments: '{"prompt":"a pirate"}',
                });
                expect(events[5]).toMatchObject({
                    output_index: 1,
                    item: { ...output[1], output: [], status: "in_progress" },
                });
                const chunks = responseStreamEvents(
                    await new Response(chatStream).text(),
                );
                content = chunks
                    .map((chunk) => {
                        const choices = chunk.choices as {
                            delta: { content?: string; tool_calls?: unknown };
                            finish_reason?: string;
                        }[];
                        expect(choices?.[0]?.delta.tool_calls).toBeUndefined();
                        expect(choices?.[0]?.finish_reason).not.toBe(
                            "tool_calls",
                        );
                        return choices?.[0]?.delta.content ?? "";
                    })
                    .join("");
            } else {
                body = await response.json();
                content = chatOutputText(body);
            }
            expect(responseOutputText(body)).toBe("Finished");
            expect(body).toMatchObject({
                output: [
                    {
                        type: "function_call",
                        id: expect.stringMatching(/^fc_/),
                        call_id: "c1",
                        name: "mcp__pollinations__generateImage",
                        arguments: '{"prompt":"a pirate"}',
                        status: "completed",
                    },
                    {
                        type: "function_call_output",
                        id: expect.stringMatching(/^fco_/),
                        call_id: "c1",
                        status: "completed",
                        output: [
                            {
                                type: "input_text",
                                text: JSON.stringify({
                                    content: [
                                        {
                                            type: "text",
                                            text: "[image output omitted; use an HTTPS resource link]",
                                        },
                                        {
                                            type: "resource_link",
                                            uri: "https://images.example/pirate.png",
                                            name: "Generated image",
                                        },
                                        {
                                            type: "text",
                                            text: '{"data":[{"url":"https://images.example/pirate.png"}]}',
                                        },
                                    ],
                                }),
                            },
                        ],
                    },
                    {
                        type: "message",
                        content: [{ type: "output_text", text: "Finished" }],
                    },
                ],
            });
            expect(JSON.stringify(body)).not.toContain(
                "U0hPVUxEX05PVF9SRUFDSF9NT0RFTA==",
            );
            expect(content).toContain(
                '<details type="tool_calls" done="true" id="c1" name="generateImage" arguments="{&quot;prompt&quot;:&quot;a pirate&quot;}">',
            );
            expect(content).toContain("[image output omitted");
            expect(content).not.toContain("U0hPVUxEX05PVF9SRUFDSF9NT0RFTA==");
            expect(content).toContain(
                "![Generated image](<https://images.example/pirate.png>)",
            );
            expect(content.startsWith('\n\n<details type="tool_calls"')).toBe(
                true,
            );
            expect(content.endsWith("Finished")).toBe(true);
            expect(modelCalls).toBe(2);
            expect(toolCalls).toBe(1);
        },
    );

    it("streams SSE with usage on the final chunk when stream:true", async () => {
        const upstreamEvents = [
            {
                id: "chatcmpl-upstream",
                object: "chat.completion.chunk",
                created: 0,
                model: "openai",
                choices: [
                    {
                        index: 0,
                        delta: { role: "assistant", content: "hello " },
                        finish_reason: null,
                    },
                ],
            },
            {
                id: "chatcmpl-upstream",
                object: "chat.completion.chunk",
                created: 0,
                model: "openai",
                choices: [
                    {
                        index: 0,
                        delta: { content: "world" },
                        finish_reason: null,
                    },
                ],
            },
            {
                id: "chatcmpl-upstream",
                object: "chat.completion.chunk",
                created: 0,
                model: "openai",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: {
                    prompt_tokens: 6,
                    completion_tokens: 4,
                    total_tokens: 10,
                },
            },
        ];
        const fetchMock = vi.fn(
            async () =>
                new Response(
                    `${upstreamEvents
                        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                        .join("")}data: [DONE]\n\n`,
                    { headers: { "content-type": "text/event-stream" } },
                ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const res = await runAgent({
            messages: [{ role: "user", content: "hi" }],
            stream: true,
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        const text = await res.text();
        expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
        const dataEvents = responseStreamEvents(text);
        expect(dataEvents.find((event) => event.error)).toBeUndefined();
        const contentEvents = dataEvents.filter(
            (event) => event.type === "response.output_text.delta",
        );
        expect(contentEvents).toHaveLength(2);
        expect(contentEvents.map((event) => event.delta).join("")).toBe(
            "hello world",
        );
        const finalChunk = dataEvents.at(-1);
        expect(finalChunk?.type).toBe("response.completed");
        const completed = finalChunk?.response as {
            usage: {
                input_tokens: number;
                tool_call_counts: Record<string, number>;
            };
        };
        expect(completed.usage.tool_call_counts).toEqual({});
        expect(completed.usage.input_tokens).toBe(6);
    });

    it.each(["complete", "partial", "missing"])(
        "validates %s final usage after provisional streamed usage",
        async (finalUsage) => {
            const events = [
                {
                    choices: [{ index: 0, delta: { content: "Hello" } }],
                    usage: {
                        prompt_tokens: 6,
                        ...(finalUsage === "partial"
                            ? { completion_tokens: 0, total_tokens: 6 }
                            : {}),
                    },
                },
                ...(finalUsage === "missing"
                    ? []
                    : [
                          {
                              choices: [
                                  {
                                      index: 0,
                                      delta: {},
                                      finish_reason: "stop",
                                  },
                              ],
                              usage:
                                  finalUsage === "partial"
                                      ? { prompt_tokens: 6 }
                                      : {
                                            prompt_tokens: 6,
                                            completion_tokens: 4,
                                            total_tokens: 10,
                                        },
                          },
                      ]),
            ];
            const response = await runAgent(
                { messages: [{ role: "user", content: "hi" }], stream: true },
                {
                    ...BASE_RUNTIME,
                    fetcher: async () =>
                        new Response(
                            `${events
                                .map(
                                    (event) =>
                                        `data: ${JSON.stringify(event)}\n\n`,
                                )
                                .join("")}data: [DONE]\n\n`,
                            {
                                headers: {
                                    "content-type": "text/event-stream",
                                },
                            },
                        ),
                },
            );
            const output = responseStreamEvents(await response.text());
            if (finalUsage !== "complete") {
                expect(output.at(-1)).toMatchObject({
                    type: "response.failed",
                });
                expect(
                    output.some((event) => event.type === "response.completed"),
                ).toBe(false);
                return;
            }
            expect(output.at(-1)).toMatchObject({
                type: "response.completed",
                response: {
                    usage: {
                        input_tokens: 6,
                        output_tokens: 4,
                        total_tokens: 10,
                    },
                },
            });
            expect(output.some((event) => event.type === "error")).toBe(false);
        },
    );

    it("streams base-model errors as terminal errors", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json(
                    { error: { message: "Insufficient balance" } },
                    { status: 402 },
                ),
            ),
        );

        const response = await runAgent({
            messages: [{ role: "user", content: "hello" }],
            stream: true,
        });

        expect(response.status).toBe(200);
        const sdkResponse = response.clone();
        const sdk = new OpenAI({
            apiKey: "test",
            fetch: async () => sdkResponse,
        });
        await expect(
            sdk.responses
                .stream({ model: "test-agent", input: "hello", store: false })
                .finalResponse(),
        ).rejects.toThrow("Insufficient balance");
        const events = responseStreamEvents(await response.text());
        expect(events.find((event) => event.type === "error")).toMatchObject({
            message: "Insufficient balance",
            code: "agent_error",
            param: null,
        });
    });

    it.each([false, true])(
        "passes an empty base-model response through when stream:%s",
        async (stream) => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => {
                    if (!stream) {
                        return Response.json({
                            choices: [
                                {
                                    message: {
                                        role: "assistant",
                                        content: null,
                                    },
                                    finish_reason: "stop",
                                },
                            ],
                            usage: {
                                prompt_tokens: 1,
                                completion_tokens: 0,
                                total_tokens: 1,
                            },
                        });
                    }
                    return new Response(
                        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":0,"total_tokens":1}}\n\n' +
                            "data: [DONE]\n\n",
                        {
                            headers: {
                                "content-type": "text/event-stream",
                            },
                        },
                    );
                }),
            );

            const response = await runAgent({
                messages: [{ role: "user", content: "hello" }],
                stream,
            });

            expect(response.status).toBe(200);
            if (stream) {
                const events = responseStreamEvents(await response.text());
                expect(events.at(-1)).toMatchObject({
                    type: "response.completed",
                    response: { status: "completed", output: [] },
                });
                return;
            }
            await expect(response.json()).resolves.toMatchObject({
                status: "completed",
                output: [],
            });
        },
    );

    it.each(
        [false, true].flatMap((stream) =>
            [
                { kind: "unknown tool", name: "search", arguments: "{}" },
                {
                    kind: "malformed arguments",
                    name: "mcp__pollinations__listModels",
                    arguments: "{",
                },
            ].map((attempt) => ({ stream, ...attempt })),
        ),
    )(
        "recovers from $kind with stream=$stream and returns replayable history",
        async ({ stream, name, arguments: toolArguments }) => {
            let modelCalls = 0;
            let toolCalls = 0;
            const fetchMock = vi.fn(
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                        if (request.method === "GET")
                            return new Response(null, { status: 405 });
                        if (request.method === "DELETE")
                            return new Response(null, { status: 200 });
                        const body = (await request.json()) as {
                            id?: string;
                            method: string;
                        };
                        if (body.method === "notifications/initialized")
                            return new Response(null, { status: 202 });
                        if (body.method === "tools/call") {
                            toolCalls++;
                            throw new Error("Invalid tool must not execute");
                        }
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            result:
                                body.method === "initialize"
                                    ? {
                                          protocolVersion: "2025-06-18",
                                          capabilities: { tools: {} },
                                          serverInfo: {
                                              name: "test-mcp",
                                              version: "1.0.0",
                                          },
                                      }
                                    : {
                                          tools: [
                                              {
                                                  name: "listModels",
                                                  inputSchema: {
                                                      type: "object",
                                                  },
                                              },
                                          ],
                                      },
                        });
                    }
                    modelCalls++;
                    const body = (await request.json()) as {
                        stream?: boolean;
                        messages: { role: string; content?: unknown }[];
                    };
                    if (modelCalls === 2) {
                        expect(body.messages).toEqual(
                            expect.arrayContaining([
                                expect.objectContaining({
                                    role: "tool",
                                    content: expect.any(String),
                                }),
                            ]),
                        );
                    }
                    if (modelCalls === 3) {
                        expect(
                            body.messages.some((item) => item.role === "tool"),
                        ).toBe(false);
                    }
                    const message = {
                        role: "assistant",
                        content:
                            modelCalls === 1 ? "checking " : "Recovered answer",
                        ...(modelCalls === 1
                            ? {
                                  tool_calls: [
                                      {
                                          index: 0,
                                          id: "invalid-call",
                                          type: "function",
                                          function: {
                                              name,
                                              arguments: toolArguments,
                                          },
                                      },
                                  ],
                              }
                            : {}),
                    };
                    const finishReason =
                        modelCalls === 1 ? "tool_calls" : "stop";
                    const usage = {
                        prompt_tokens: 3,
                        completion_tokens: 2,
                        total_tokens: 5,
                    };
                    if (!body.stream) {
                        return Response.json({
                            choices: [{ message, finish_reason: finishReason }],
                            usage,
                        });
                    }
                    return new Response(
                        `${[
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: message,
                                        finish_reason: null,
                                    },
                                ],
                            },
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: {},
                                        finish_reason: finishReason,
                                    },
                                ],
                                usage,
                            },
                        ]
                            .map(
                                (event) => `data: ${JSON.stringify(event)}\n\n`,
                            )
                            .join("")}data: [DONE]\n\n`,
                        { headers: { "content-type": "text/event-stream" } },
                    );
                },
            );
            vi.stubGlobal("fetch", fetchMock);
            const runtime: PromptAgentRuntime = {
                ...BASE_RUNTIME,
                config: {
                    ...BASE_RUNTIME.config,
                    mcpServers: ["pollinations"],
                },
            };
            const response = await runAgent(
                {
                    messages: [{ role: "user", content: "look up cats" }],
                    stream,
                },
                runtime,
            );
            expect(response.status).toBe(200);
            let result: {
                output: unknown[];
                usage: { tool_call_counts: Record<string, number> };
            };
            if (stream) {
                const events = responseStreamEvents(await response.text());
                expect(events.some((event) => event.type === "error")).toBe(
                    false,
                );
                expect(
                    events.some((event) => event.type === "response.failed"),
                ).toBe(false);
                result = events.find(
                    (event) => event.type === "response.completed",
                )?.response as typeof result;
            } else {
                result = await response.json();
            }
            expect(modelCalls).toBe(2);
            expect(toolCalls).toBe(0);
            expect(responseOutputText(result)).toBe(
                "checking Recovered answer",
            );
            expect(result.output).toEqual([
                expect.objectContaining({
                    type: "message",
                    status: "completed",
                }),
            ]);
            expect(result.usage.tool_call_counts).toEqual({});
            const replay = await runAgent(
                {
                    messages: [
                        ...result.output,
                        { role: "user", content: "Continue" },
                    ],
                },
                runtime,
            );
            expect(replay.status).toBe(200);
            expect(responseOutputText(await replay.json())).toBe(
                "Recovered answer",
            );
            expect(modelCalls).toBe(3);
            expect(toolCalls).toBe(0);
        },
    );

    it.each(
        ["http", "protocol", "execution", "network"].flatMap((kind) =>
            [false, true].map((stream) => ({ kind, stream })),
        ),
    )(
        "returns structured $kind tool errors with stream=$stream",
        async ({ kind, stream }) => {
            let modelCalls = 0;
            const failureMessage = "upstream boom <failed>";
            const binaryData = "UFJJVkFURV9CSU5BUlk=";
            const fetchMock = vi.fn(
                async (input: RequestInfo | URL, init?: RequestInit) => {
                    const request = new Request(input, init);
                    if (request.url === POLLINATIONS_MCP_PROXY_URL) {
                        if (request.method === "GET") {
                            return new Response(null, { status: 405 });
                        }
                        if (request.method === "DELETE") {
                            return new Response(null, { status: 200 });
                        }
                        const body = (await request.json()) as {
                            id?: string;
                            method: string;
                        };
                        if (body.method === "initialize") {
                            return Response.json({
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    protocolVersion: "2025-06-18",
                                    capabilities: { tools: {} },
                                    serverInfo: {
                                        name: "test-mcp",
                                        version: "1.0.0",
                                    },
                                },
                            });
                        }
                        if (body.method === "notifications/initialized") {
                            return new Response(null, { status: 202 });
                        }
                        if (body.method === "tools/list") {
                            return Response.json({
                                jsonrpc: "2.0",
                                id: body.id,
                                result: {
                                    tools: [
                                        {
                                            name: "listModels",
                                            inputSchema: { type: "object" },
                                        },
                                    ],
                                },
                            });
                        }
                        if (kind === "http") {
                            return new Response(failureMessage, {
                                status: 500,
                            });
                        }
                        if (kind === "network") throw new Error(failureMessage);
                        return Response.json({
                            jsonrpc: "2.0",
                            id: body.id,
                            ...(kind === "protocol"
                                ? {
                                      error: {
                                          code: -32603,
                                          message: failureMessage,
                                      },
                                  }
                                : {
                                      result: {
                                          isError: true,
                                          content: [
                                              {
                                                  type: "text",
                                                  text: failureMessage,
                                              },
                                              {
                                                  type: "image",
                                                  data: binaryData,
                                                  mimeType: "image/png",
                                              },
                                          ],
                                      },
                                  }),
                        });
                    }

                    modelCalls++;
                    if (modelCalls === 2) {
                        const body = await request.json();
                        expect(JSON.stringify(body)).toContain(failureMessage);
                        expect(JSON.stringify(body)).not.toContain(binaryData);
                    }
                    const message =
                        modelCalls === 1
                            ? {
                                  role: "assistant",
                                  content: "",
                                  tool_calls: [
                                      {
                                          index: 0,
                                          id: "c1",
                                          type: "function",
                                          function: {
                                              name: "mcp__pollinations__listModels",
                                              arguments: "{}",
                                          },
                                      },
                                  ],
                              }
                            : {
                                  role: "assistant",
                                  content: "sorry, lookup failed",
                              };
                    const finish_reason =
                        modelCalls === 1 ? "tool_calls" : "stop";
                    const usage = {
                        prompt_tokens: 2,
                        completion_tokens: 2,
                        total_tokens: 4,
                    };
                    if (!stream) {
                        return Response.json({
                            choices: [{ message, finish_reason }],
                            usage,
                        });
                    }
                    return new Response(
                        `${[
                            {
                                choices: [
                                    {
                                        index: 0,
                                        delta: message,
                                        finish_reason: null,
                                    },
                                ],
                            },
                            {
                                choices: [
                                    { index: 0, delta: {}, finish_reason },
                                ],
                                usage,
                            },
                        ]
                            .map(
                                (event) => `data: ${JSON.stringify(event)}\n\n`,
                            )
                            .join("")}data: [DONE]\n\n`,
                        { headers: { "content-type": "text/event-stream" } },
                    );
                },
            );
            vi.stubGlobal("fetch", fetchMock);

            const res = await runAgent(
                {
                    messages: [{ role: "user", content: "look up cats" }],
                    stream,
                },
                {
                    ...BASE_RUNTIME,
                    config: {
                        ...BASE_RUNTIME.config,
                        mcpServers: ["pollinations"],
                    },
                },
            );
            // A tool failure does not fail the request.
            expect(res.status).toBe(200);
            const chatSource = res.clone().body;
            if (!chatSource) throw new Error("Missing response body");
            const responseText = await res.text();
            const events = stream ? responseStreamEvents(responseText) : [];
            const json = stream
                ? events.at(-1)?.response
                : JSON.parse(responseText);
            expect(responseOutputText(json)).toBe("sorry, lookup failed");
            const call = {
                type: "function_call",
                id: expect.stringMatching(/^fc_/),
                call_id: "c1",
                name: "mcp__pollinations__listModels",
                arguments: "{}",
                status: "completed",
            };
            const result = {
                type: "function_call_output",
                id: expect.stringMatching(/^fco_/),
                call_id: "c1",
                status: "completed",
                output: [{ type: "input_text", text: expect.any(String) }],
            };
            expect(json).toMatchObject({
                status: "completed",
                output: [
                    call,
                    result,
                    expect.objectContaining({ type: "message" }),
                ],
                usage: {
                    input_tokens: 4,
                    output_tokens: 4,
                    total_tokens: 8,
                    tool_call_counts: { mcp_call: 1 },
                },
            });
            const output = (json as { output: AgentOutputItem[] }).output;
            const toolResult = output[1];
            if (toolResult.type !== "function_call_output") {
                throw new Error("Missing completed tool result");
            }
            expect(JSON.parse(functionOutputText(toolResult.output))).toEqual({
                isError: true,
                content: [
                    {
                        type: "text",
                        text: expect.stringContaining(failureMessage),
                    },
                    ...(kind === "execution"
                        ? [
                              {
                                  type: "text",
                                  text: "[image output omitted; use an HTTPS resource link]",
                              },
                          ]
                        : []),
                ],
            });
            expect(JSON.stringify(json)).not.toContain(binaryData);
            if (stream) {
                expect(events.map((event) => event.sequence_number)).toEqual(
                    events.map((_, index) => index),
                );
                expect(
                    events
                        .filter(
                            (event) =>
                                event.type === "response.output_item.done",
                        )
                        .map((event) => ({
                            output_index: event.output_index,
                            item: event.item,
                        })),
                ).toEqual(
                    output.map((item, output_index) => ({
                        output_index,
                        item,
                    })),
                );
                expect(
                    events.filter(
                        (event) =>
                            event.type ===
                            "response.function_call_arguments.delta",
                    ),
                ).toEqual([
                    expect.objectContaining({
                        item_id: output[0].id,
                        output_index: 0,
                        delta: "{}",
                    }),
                ]);
                expect(
                    events.filter(
                        (event) =>
                            event.type ===
                            "response.function_call_arguments.done",
                    ),
                ).toEqual([
                    expect.objectContaining({
                        item_id: output[0].id,
                        output_index: 0,
                        arguments: "{}",
                    }),
                ]);
                expect(
                    events.filter(
                        (event) => event.type === "response.completed",
                    ),
                ).toHaveLength(1);
                expect(events.at(-1)?.type).toBe("response.completed");
            }
            const content = stream
                ? responseStreamEvents(
                      await new Response(
                          responsesToChatStream(chatSource, "test-agent"),
                      ).text(),
                  )
                      .map((chunk) => {
                          const choices = chunk.choices as {
                              delta: { content?: string; tool_calls?: unknown };
                              finish_reason?: string;
                          }[];
                          expect(
                              choices?.[0]?.delta.tool_calls,
                          ).toBeUndefined();
                          expect(choices?.[0]?.finish_reason).not.toBe(
                              "tool_calls",
                          );
                          return choices?.[0]?.delta.content ?? "";
                      })
                      .join("")
                : chatOutputText(json);
            expect(content).toContain(
                '<details type="tool_calls" done="true" id="c1" name="listModels" arguments="{}">',
            );
            expect(content).toContain("<summary>Tool Failed</summary>");
            expect(content).toContain("upstream boom &lt;failed&gt;");
            expect(content).not.toContain("[object Object]");
            expect(content).not.toContain(binaryData);
            expect(content.endsWith("sorry, lookup failed")).toBe(true);
            // The model recovers on the next turn after the failed tool.
            expect(modelCalls).toBe(2);
        },
    );

    it.each([false, true])(
        "fails instead of returning completed when base model ends with finish_reason error (stream:%s)",
        async (stream) => {
            const validUsage = {
                prompt_tokens: 10,
                completion_tokens: 4,
                total_tokens: 14,
            };
            vi.stubGlobal(
                "fetch",
                vi.fn(async () =>
                    stream
                        ? new Response(
                              'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n' +
                                  `data: ${JSON.stringify({
                                      choices: [
                                          {
                                              delta: {},
                                              finish_reason: "error",
                                              error: {
                                                  message: "Upstream aborted",
                                              },
                                          },
                                      ],
                                      usage: validUsage,
                                  })}\n\n` +
                                  "data: [DONE]\n\n",
                              {
                                  headers: {
                                      "content-type": "text/event-stream",
                                  },
                              },
                          )
                        : Response.json({
                              choices: [
                                  {
                                      message: {
                                          role: "assistant",
                                          content: "partial",
                                      },
                                      finish_reason: "error",
                                      error: { message: "Upstream aborted" },
                                  },
                              ],
                              usage: validUsage,
                          }),
                ),
            );

            const response = await runAgent({
                messages: [{ role: "user", content: "hello" }],
                stream,
            });

            if (!stream) {
                expect(response.status).toBe(502);
                await expect(response.json()).resolves.toMatchObject({
                    error: { code: "agent_error", message: "Upstream aborted" },
                });
            } else {
                const events = responseStreamEvents(await response.text());
                expect(
                    events.some((event) => event.type === "response.completed"),
                ).toBe(false);
                expect(events).toContainEqual(
                    expect.objectContaining({
                        type: "response.failed",
                        response: expect.objectContaining({
                            status: "failed",
                            error: {
                                code: "agent_error",
                                message: "Upstream aborted",
                            },
                        }),
                    }),
                );
            }
        },
    );
});
