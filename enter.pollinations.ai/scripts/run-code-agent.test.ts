import assert from "node:assert/strict";
import { test } from "node:test";
import createWorker from "../src/services/code-agent-runtime.js";
import { type CodeAgent, localFetch } from "./run-code-agent.ts";

const origin = "https://gen.pollinations.ai";
const request = () =>
    new Request(`${origin}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "local", input: "hello", stream: false }),
    });

test("only Gen receives the key and the 65th request never leaves", async () => {
    let sent = 0;
    const send = localFetch("local-test", async (input, init) => {
        const req = new Request(input, init);
        assert.equal(req.redirect, "manual");
        assert.equal(
            req.headers.get("authorization"),
            sent === 0 ? null : "Bearer local-test",
        );
        sent++;
        return new Response();
    });
    await send(`${origin}.example/test`);
    for (let i = 1; i < 64; i++) await send(origin);
    await assert.rejects(send(origin), /64 outgoing/);
    assert.equal(sent, 64);
});

test("a typed agent uses the hosted tool and step limits", async (t) => {
    let modelCalls = 0,
        toolCalls = 0;
    t.mock.method(
        globalThis,
        "fetch",
        localFetch("local-test", async (input) => {
            const req = new Request(input);
            const body = await req.json();
            if (req.url === `${origin}/mcp/example`) {
                const result =
                    body.method === "tools/list"
                        ? {
                              tools: [
                                  {
                                      name: "echo",
                                      inputSchema: {
                                          type: "object",
                                          properties: {},
                                      },
                                  },
                              ],
                          }
                        : { content: [{ type: "text", text: "ok" }] };
                if (body.method === "tools/call") toolCalls++;
                return Response.json({ jsonrpc: "2.0", id: body.id, result });
            }
            assert.equal(req.url, `${origin}/v1/chat/completions`);
            const id = `call_${++modelCalls}`;
            return Response.json({
                id,
                model: "openai-fast",
                object: "chat.completion",
                created: 1,
                choices: [
                    {
                        index: 0,
                        finish_reason: "tool_calls",
                        message: {
                            role: "assistant",
                            content: null,
                            tool_calls: [
                                {
                                    id,
                                    type: "function",
                                    function: {
                                        name: "mcp__example__echo",
                                        arguments: "{}",
                                    },
                                },
                            ],
                        },
                    },
                ],
                usage: {
                    prompt_tokens: 3,
                    completion_tokens: 1,
                    total_tokens: 4,
                },
            });
        }),
    );
    const agent: CodeAgent = async ({ model, respond, mcp }) => {
        const tools = await mcp.tools("example");
        const response = await respond({ model: model("openai-fast"), tools });
        assert.equal(modelCalls, 8);
        const execute = tools.mcp__example__echo.execute;
        assert.ok(execute);
        for (let i = 0; i < 8; i++)
            await execute(
                {},
                { toolCallId: String(i), messages: [], context: {} },
            );
        await assert.rejects(
            async () =>
                execute({}, { toolCallId: "17", messages: [], context: {} }),
            /16 tool calls/,
        );
        return response;
    };
    const response = await createWorker(agent).fetch(request(), {
        POLLINATIONS_BASE_URL: origin,
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(toolCalls, 16);
});
