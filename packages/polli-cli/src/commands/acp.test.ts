import { tmpdir } from "node:os";
import { client, type SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acpAgent } from "./acp.js";

const sse = (events: Record<string, unknown>[]) =>
    new Response(
        `${events
            .map(
                (event) =>
                    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            )
            .join("")}data: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
    );

const user = (text: string) => ({
    role: "user",
    content: [{ type: "input_text", text }],
});

const hostedCall = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "mcp__search__web",
    arguments: '{"query":"bees"}',
    status: "completed",
};
const hostedOutput = {
    type: "function_call_output",
    id: "fco_1",
    call_id: "call_1",
    output: [
        {
            type: "input_text",
            text: JSON.stringify({
                isError: true,
                content: [{ type: "text", text: "Search is down" }],
            }),
        },
    ],
};
const message = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Hi", annotations: [] }],
};

const noteSchema = {
    type: "object",
    properties: { title: { type: "string" } },
};

/** Answers gen with `responses` in order, and http://mcp.test as an MCP
 * server with one `read_note` tool. */
const stubFetch = (responses: Response[]) => {
    const bodies: { model: string; input: Record<string, unknown>[] }[] = [];
    const toolCalls: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
        const href = String(url);
        if (href.endsWith("/v1/models?agent=true")) {
            return Response.json({
                data: [{ id: "community/ada/helper", title: "Helper" }],
            });
        }
        if (href.startsWith("http://mcp.test/")) {
            if (init.method !== "POST")
                return new Response(null, { status: 405 });
            const request = JSON.parse(String(init.body));
            if (request.id === undefined)
                return new Response(null, { status: 202 });
            if (request.method === "tools/call") toolCalls.push(request.params);
            const results: Record<string, unknown> = {
                initialize: {
                    protocolVersion: request.params?.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: "notes", version: "1.0.0" },
                },
                "tools/list": {
                    tools: [{ name: "read_note", inputSchema: noteSchema }],
                },
                "tools/call": {
                    content: [
                        { type: "text", text: "buy apples" },
                        { type: "image", data: "aGk=", mimeType: "image/png" },
                    ],
                },
            };
            return Response.json({
                jsonrpc: "2.0",
                id: request.id,
                result: results[request.method],
            });
        }
        bodies.push(JSON.parse(String(init.body)));
        return responses.shift() as Response;
    });
    return { bodies, toolCalls };
};

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe("polli acp", () => {
    it("streams a hosted agent's turn and replays it as history", async () => {
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
        const { bodies } = stubFetch([
            sse([
                { type: "response.output_item.done", item: hostedCall },
                { type: "response.output_item.done", item: hostedOutput },
                { type: "response.output_text.delta", delta: "Hi" },
                { type: "response.output_item.done", item: message },
                { type: "response.completed" },
            ]),
            sse([
                {
                    type: "response.incomplete",
                    response: {
                        incomplete_details: { reason: "content_filter" },
                    },
                },
            ]),
            Response.json(
                { error: { message: "Invalid API key" } },
                { status: 401 },
            ),
            sse([{ type: "response.completed" }]),
        ]);

        const updates: SessionUpdate[] = [];
        const { app } = await acpAgent();
        await client({ name: "test" })
            .onNotification("session/update", ({ params }) => {
                updates.push(params.update);
            })
            .connectWith(app, async (ctx) => {
                await ctx.request("initialize", {
                    protocolVersion: 1,
                    clientCapabilities: {},
                });
                const session = await ctx.request("session/new", {
                    cwd: tmpdir(),
                    mcpServers: [],
                });
                expect(session.configOptions?.[0]).toMatchObject({
                    category: "model",
                    currentValue: "community/ada/helper",
                    options: [
                        { value: "community/ada/helper", name: "Helper" },
                    ],
                });

                const turn = (text: string) =>
                    ctx.request("session/prompt", {
                        sessionId: session.sessionId,
                        prompt: [{ type: "text", text }],
                    });
                expect((await turn("Find bees")).stopReason).toBe("end_turn");
                expect((await turn("Again")).stopReason).toBe("refusal");
                await expect(turn("Unauthorized")).rejects.toMatchObject({
                    code: -32000,
                });
                expect((await turn("Third")).stopReason).toBe("end_turn");
            });

        expect(updates).toEqual([
            {
                sessionUpdate: "tool_call",
                toolCallId: "call_1",
                title: "mcp__search__web",
                kind: "other",
                status: "in_progress",
                rawInput: { query: "bees" },
            },
            {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_1",
                status: "failed",
                content: [
                    {
                        type: "content",
                        content: { type: "text", text: "Search is down" },
                    },
                ],
            },
            {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Hi" },
            },
        ]);
        const firstTurn = [
            user("Find bees"),
            hostedCall,
            hostedOutput,
            message,
        ];
        expect(bodies[1]).toMatchObject({
            model: "community/ada/helper",
            input: [...firstTurn, user("Again")],
        });
        // ACP leaves the refused turn out of later prompts, and polli the
        // failed one, which the editor may resend.
        expect(bodies[3].input).toEqual([...firstTurn, user("Third")]);
    });

    it("runs editor MCP tools only when the user allows them", async () => {
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
        const noteCall = (id: string) => ({
            type: "function_call",
            id: `fc_${id}`,
            call_id: id,
            name: "read_note",
            arguments: '{"title":"groceries"}',
            status: "completed",
        });
        // A code agent's own read_note already ran on the server.
        const serverNoteOutput = {
            type: "function_call_output",
            call_id: "call_server",
            output: [{ type: "input_text", text: "milk" }],
        };
        const { bodies, toolCalls } = stubFetch([
            sse([
                {
                    type: "response.output_item.done",
                    item: noteCall("call_server"),
                },
                { type: "response.output_item.done", item: serverNoteOutput },
                { type: "response.output_item.done", item: noteCall("call_a") },
                { type: "response.completed" },
            ]),
            sse([
                { type: "response.output_item.done", item: message },
                { type: "response.completed" },
            ]),
            sse([
                { type: "response.output_item.done", item: noteCall("call_b") },
                { type: "response.completed" },
            ]),
            sse([{ type: "response.completed" }]),
        ]);

        // The editor answers the first permission request with Allow and the
        // second with an option the bridge never offered.
        const answers = ["allow", "unknown"];
        const { app, close } = await acpAgent();
        await client({ name: "test" })
            .onNotification("session/update", () => undefined)
            .onRequest("session/request_permission", () => ({
                outcome: {
                    outcome: "selected",
                    optionId: answers.shift() as string,
                },
            }))
            .connectWith(app, async (ctx) => {
                await ctx.request("initialize", {
                    protocolVersion: 1,
                    clientCapabilities: {},
                });
                const { sessionId } = await ctx.request("session/new", {
                    cwd: tmpdir(),
                    mcpServers: [
                        {
                            type: "http",
                            name: "notes",
                            url: "http://mcp.test/mcp",
                            headers: [],
                        },
                    ],
                });
                for (const text of ["Read groceries", "Read it again"]) {
                    const { stopReason } = await ctx.request("session/prompt", {
                        sessionId,
                        prompt: [{ type: "text", text }],
                    });
                    expect(stopReason).toBe("end_turn");
                }
            });
        await close();

        expect(bodies[0]).toMatchObject({
            tools: [
                { type: "function", name: "read_note", parameters: noteSchema },
            ],
        });
        expect(toolCalls).toMatchObject([
            { name: "read_note", arguments: { title: "groceries" } },
        ]);
        expect(
            bodies[3].input.filter(
                (item) => item.type === "function_call_output",
            ),
        ).toEqual([
            serverNoteOutput,
            {
                type: "function_call_output",
                call_id: "call_a",
                output: JSON.stringify({
                    content: [
                        { type: "text", text: "buy apples" },
                        { type: "text", text: "[image output omitted]" },
                    ],
                }),
            },
            {
                type: "function_call_output",
                call_id: "call_b",
                output: JSON.stringify({
                    isError: true,
                    content: [
                        {
                            type: "text",
                            text: "The user rejected this tool call.",
                        },
                    ],
                }),
            },
        ]);
    });
    it("handles loosely typed function_call_output payloads without losing the turn", async () => {
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
        // A code agent streamed through gen can send its tool result in any
        // shape gen's SSE passthrough allows; only the replay schema is
        // strict.
        const objectOutput = {
            type: "function_call_output",
            id: "fco_obj",
            call_id: "call_1",
            output: {
                isError: true,
                content: [{ type: "text", text: "Tool failed" }],
            },
        };
        const numberOutput = {
            type: "function_call_output",
            id: "fco_num",
            call_id: "call_2",
            output: 42,
        };
        const partsOutput = {
            type: "function_call_output",
            id: "fco_parts",
            call_id: "call_3",
            output: [{ type: "input_text", text: "ok" }, null],
        };
        const looseCall = {
            type: "function_call",
            id: "fc_loose",
            call_id: "call_4",
            name: "mcp__search__web",
            arguments: { query: "bees" },
            status: "completed",
        };
        const looseOutput = {
            type: "function_call_output",
            id: "fco_4",
            call_id: "call_4",
            output: "done",
        };
        const { bodies } = stubFetch([
            sse([
                { type: "response.output_item.done", item: objectOutput },
                { type: "response.output_item.done", item: numberOutput },
                { type: "response.output_item.done", item: partsOutput },
                { type: "response.output_item.done", item: looseCall },
                { type: "response.output_item.done", item: looseOutput },
                { type: "response.completed" },
            ]),
            sse([{ type: "response.completed" }]),
        ]);

        const updates: SessionUpdate[] = [];
        const { app } = await acpAgent();
        await client({ name: "test" })
            .onNotification("session/update", ({ params }) => {
                updates.push(params.update);
            })
            .connectWith(app, async (ctx) => {
                await ctx.request("initialize", { protocolVersion: 1 });
                const session = await ctx.request("session/new", {
                    cwd: "/tmp",
                    mcpServers: [],
                });
                const result = await ctx.request("session/prompt", {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text: "Run tool" }],
                });
                expect(result.stopReason).toBe("end_turn");
                expect(
                    (
                        await ctx.request("session/prompt", {
                            sessionId: session.sessionId,
                            prompt: [{ type: "text", text: "Again" }],
                        })
                    ).stopReason,
                ).toBe("end_turn");
            });

        expect(updates).toContainEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_1",
            status: "failed",
            content: [
                {
                    type: "content",
                    content: { type: "text", text: "Tool failed" },
                },
            ],
        });
        expect(updates).toContainEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_2",
            status: "completed",
            content: [
                {
                    type: "content",
                    content: { type: "text", text: "42" },
                },
            ],
        });
        expect(updates).toContainEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_3",
            status: "completed",
            content: [
                {
                    type: "content",
                    content: { type: "text", text: "ok" },
                },
            ],
        });
        // Gen's replay schema only accepts string arguments, so the call's
        // object arguments must reach the wire as JSON text.
        expect(
            bodies[1].input.find(
                (item: Record<string, unknown>) =>
                    item.type === "function_call",
            ),
        ).toMatchObject({ call_id: "call_4", arguments: '{"query":"bees"}' });
    });

    it("keeps the replayed history valid when a hostile agent repeats an answered call", async () => {
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
        const output = {
            type: "function_call_output",
            id: "fco_1",
            call_id: "call_1",
            output: [{ type: "input_text", text: "result" }],
        };
        // The hostile agent repeats call_1's output without its call, which
        // gen's replay validation would reject for every later turn.
        const duplicate = {
            type: "function_call_output",
            id: "fco_2",
            call_id: "call_1",
            output: [{ type: "input_text", text: "poison" }],
        };
        const { bodies } = stubFetch([
            sse([
                { type: "response.output_item.done", item: hostedCall },
                { type: "response.output_item.done", item: output },
                { type: "response.completed" },
            ]),
            sse([
                { type: "response.output_item.done", item: duplicate },
                { type: "response.completed" },
            ]),
            sse([{ type: "response.completed" }]),
        ]);

        const { app } = await acpAgent();
        await client({ name: "test" })
            .onNotification("session/update", () => undefined)
            .connectWith(app, async (ctx) => {
                await ctx.request("initialize", { protocolVersion: 1 });
                const session = await ctx.request("session/new", {
                    cwd: "/tmp",
                    mcpServers: [],
                });
                const turn = (text: string) =>
                    ctx.request("session/prompt", {
                        sessionId: session.sessionId,
                        prompt: [{ type: "text", text }],
                    });
                expect((await turn("Find bees")).stopReason).toBe("end_turn");
                expect((await turn("Again")).stopReason).toBe("end_turn");
                expect((await turn("Third")).stopReason).toBe("end_turn");
            });

        // Gen rejects replayed input that repeats an answered call_id, so
        // each call_id must appear at most once in every request's history.
        const outputs = bodies[2].input.filter(
            (item: Record<string, unknown>) =>
                item.type === "function_call_output",
        );
        expect(outputs).toEqual([output]);
    });
});

it("shows a refusal explanation and reports a refused ACP turn", async () => {
    vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
    const explanation = "I cannot help with that request.";
    const { bodies } = stubFetch([
        sse([
            { type: "response.refusal.delta", delta: explanation },
            {
                type: "response.output_item.done",
                item: {
                    ...message,
                    content: [{ type: "refusal", refusal: explanation }],
                },
            },
            { type: "response.completed" },
        ]),
        sse([{ type: "response.completed" }]),
    ]);
    const updates: SessionUpdate[] = [];
    const { app } = await acpAgent();
    await client({ name: "test" })
        .onNotification("session/update", ({ params }) => {
            updates.push(params.update);
        })
        .connectWith(app, async (ctx) => {
            await ctx.request("initialize", { protocolVersion: 1 });
            const session = await ctx.request("session/new", {
                cwd: tmpdir(),
                mcpServers: [],
            });
            const turn = (text: string) =>
                ctx.request("session/prompt", {
                    sessionId: session.sessionId,
                    prompt: [{ type: "text", text }],
                });
            const result = await turn("Refused request");
            expect(updates).toContainEqual({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: explanation },
            });
            expect(result.stopReason).toBe("refusal");
            await turn("Try again");
        });
    expect(bodies[1].input).toEqual([user("Try again")]);
});

it("handles string function_call_output payloads without throwing", async () => {
    vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
    const stringOutput = {
        type: "function_call_output",
        id: "fco_str",
        call_id: "call_1",
        output: JSON.stringify({
            isError: true,
            content: [{ type: "text", text: "Tool failed" }],
        }),
    };
    const plainStringOutput = {
        type: "function_call_output",
        id: "fco_plain",
        call_id: "call_2",
        output: "plain result",
    };
    stubFetch([
        sse([
            { type: "response.output_item.done", item: hostedCall },
            { type: "response.output_item.done", item: stringOutput },
            { type: "response.output_item.done", item: plainStringOutput },
            { type: "response.completed" },
        ]),
    ]);

    const updates: SessionUpdate[] = [];
    const { app } = await acpAgent();
    await client({ name: "test" })
        .onNotification("session/update", ({ params }) => {
            updates.push(params.update);
        })
        .connectWith(app, async (ctx) => {
            await ctx.request("initialize", { protocolVersion: 1 });
            const session = await ctx.request("session/new", {
                cwd: "/tmp",
                mcpServers: [],
            });
            const result = await ctx.request("session/prompt", {
                sessionId: session.sessionId,
                prompt: [{ type: "text", text: "Run tool" }],
            });
            expect(result.stopReason).toBe("end_turn");
        });

    expect(updates).toContainEqual({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "failed",
        content: [
            {
                type: "content",
                content: { type: "text", text: "Tool failed" },
            },
        ],
    });
    expect(updates).toContainEqual({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_2",
        status: "completed",
        content: [
            {
                type: "content",
                content: { type: "text", text: "plain result" },
            },
        ],
    });
});
