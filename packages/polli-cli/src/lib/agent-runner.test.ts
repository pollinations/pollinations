import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    MAX_AGENT_SOURCE_BYTES,
    runAgentFile,
    supportsLocalAgentRunner,
} from "./agent-runner.js";

const directories: string[] = [];

function agentFile(name: string, source: string): string {
    const directory = mkdtempSync(join(tmpdir(), "polli-agent-test-"));
    directories.push(directory);
    const path = join(directory, name);
    writeFileSync(path, source);
    return path;
}

afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function completionResponse(text: string): Response {
    return Response.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: "openai-fast",
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: text },
                finish_reason: "stop",
            },
        ],
        usage: {
            prompt_tokens: 2,
            completion_tokens: 1,
            total_tokens: 3,
        },
    });
}

function completionStreamResponse(text: string): Response {
    const encoder = new TextEncoder();
    const chunks = [
        {
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 0,
            model: "openai-fast",
            choices: [
                {
                    index: 0,
                    delta: { role: "assistant", content: text },
                    finish_reason: null,
                },
            ],
        },
        {
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 0,
            model: "openai-fast",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
                prompt_tokens: 2,
                completion_tokens: 1,
                total_tokens: 3,
            },
        },
    ];
    const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
    return new Response(
        new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(body));
                controller.close();
            },
        }),
        {
            headers: { "content-type": "text/event-stream" },
        },
    );
}

describe("local code agent runner", () => {
    it("checks Node support", () => {
        expect(supportsLocalAgentRunner("20.19.0")).toBe(false);
        expect(supportsLocalAgentRunner("22.14.0")).toBe(false);
        expect(supportsLocalAgentRunner("22.15.0")).toBe(true);
        expect(supportsLocalAgentRunner("24.0.0")).toBe(true);
    });

    it("runs a typed agent with the production runtime and scopes the key", async () => {
        const seen: {
            url: string;
            authorization: string | null;
            redirect: RequestRedirect;
        }[] = [];
        const mockFetch: typeof fetch = async (input, init) => {
            const request =
                input instanceof Request ? input : new Request(input, init);
            seen.push({
                url: request.url,
                authorization: request.headers.get("authorization"),
                redirect: request.redirect,
            });
            if (request.url === "https://example.test/external") {
                return Response.json({
                    authorization: request.headers.get("authorization"),
                });
            }
            if (request.url === "http://pollinations.test/redirect") {
                return new Response(null, {
                    status: 302,
                    headers: { location: "https://evil.test/" },
                });
            }
            if (request.url.endsWith("/v1/chat/completions")) {
                return completionResponse("Hello from mock");
            }
            return new Response("ok");
        };
        const path = agentFile(
            "agent.ts",
            `
import { stepCountIs } from "ai";

enum Mode {
    Brief = "brief",
}

const agent = async ({ request, pollinations, model, respond }) => {
    if (request.headers.has("authorization")) {
        throw new Error("incoming request must not carry an API key");
    }
    if (Mode.Brief !== "brief") throw new Error("enum was not transformed");

    const redirect = await pollinations("/redirect");
    if (redirect.status !== 302) throw new Error("redirect response changed");

    const external = await fetch("https://example.test/external", {
        headers: { authorization: "caller" },
    });
    const externalBody = await external.json();
    if (externalBody.authorization !== "caller") {
        throw new Error("external request authorization changed");
    }

    return respond({
        model: model("openai-fast"),
        instructions: "Be brief",
        stopWhen: stepCountIs(2),
    });
};

export default agent;
`,
        );
        const response = await runAgentFile({
            filePath: path,
            prompt: "Say hello",
            baseUrl: "http://pollinations.test",
            apiKey: "sk_test",
            fetch: mockFetch,
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.output[0].content[0].text).toBe("Hello from mock");

        expect(seen).toEqual([
            {
                url: "http://pollinations.test/redirect",
                authorization: "Bearer sk_test",
                redirect: "manual",
            },
            {
                url: "https://example.test/external",
                authorization: "caller",
                redirect: "follow",
            },
            {
                url: "http://pollinations.test/v1/chat/completions",
                authorization: "Bearer sk_test",
                redirect: "manual",
            },
        ]);
    }, 30_000);

    it("keeps the fetch wrapper installed until a streaming response finishes", async () => {
        const mockFetch: typeof fetch = async (input, init) => {
            const request =
                input instanceof Request ? input : new Request(input, init);
            return new Response(
                request.headers.get("authorization") ?? "missing",
            );
        };
        const path = agentFile(
            "agent.ts",
            `
export default function () {
    let sent = false;
    const encoder = new TextEncoder();
    return new Response(
        new ReadableStream({
            async pull(controller) {
                if (sent) return;
                sent = true;
                const response = await fetch("http://pollinations.test/after-return");
                controller.enqueue(encoder.encode(await response.text()));
                controller.close();
            },
        }),
    );
}
`,
        );
        const response = await runAgentFile({
            filePath: path,
            prompt: "Read later",
            baseUrl: "http://pollinations.test",
            apiKey: "sk_after",
            fetch: mockFetch,
        });
        expect(await response.text()).toBe("Bearer sk_after");
    }, 30_000);

    it("streams Responses events through the real runtime", async () => {
        const mockFetch: typeof fetch = async (input, init) => {
            const request =
                input instanceof Request ? input : new Request(input, init);
            expect(request.headers.get("authorization")).toBe(
                "Bearer sk_stream",
            );
            return completionStreamResponse("Hello stream");
        };
        const path = agentFile(
            "agent.ts",
            `
export default ({ model, respond }) =>
    respond({
        model: model("openai-fast"),
        instructions: "Be brief",
    });
`,
        );
        const previousFetch = globalThis.fetch;
        const response = await runAgentFile({
            filePath: path,
            prompt: "Say hello",
            baseUrl: "http://pollinations.test",
            apiKey: "sk_stream",
            stream: true,
            fetch: mockFetch,
        });
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain("response.output_text.done");
        expect(body).toContain("Hello stream");
        expect(globalThis.fetch).toBe(previousFetch);
    }, 30_000);

    it("caps outgoing requests at 64", async () => {
        let platforms = 0;
        const mockFetch: typeof fetch = async () => {
            platforms += 1;
            return new Response("ok");
        };
        const path = agentFile(
            "agent.ts",
            `
export default async function () {
    for (let index = 0; index < 65; index += 1) {
        await fetch("http://pollinations.test/request");
    }
    return new Response("never");
}
`,
        );
        const response = await runAgentFile({
            filePath: path,
            prompt: "Loop",
            baseUrl: "http://pollinations.test",
            apiKey: "sk_cap",
            fetch: mockFetch,
        });
        expect(response.status).toBe(502);
        const body = await response.json();
        expect(body.error.message).toContain("maximum of 64 outgoing requests");
        expect(platforms).toBe(64);
    }, 30_000);

    it("caps MCP tools at 16 calls per request", async () => {
        let mcpRequests = 0;
        const mockFetch: typeof fetch = async (input, init) => {
            const request =
                input instanceof Request ? input : new Request(input, init);
            expect(request.headers.get("authorization")).toBe("Bearer sk_mcp");
            mcpRequests += 1;
            const message = await request.json();
            if (message.method === "tools/list") {
                return Response.json({
                    jsonrpc: "2.0",
                    id: message.id,
                    result: {
                        tools: [
                            {
                                name: "echo",
                                description: "Echo",
                                inputSchema: {
                                    type: "object",
                                    properties: {},
                                },
                            },
                        ],
                    },
                });
            }
            return Response.json({
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [] },
            });
        };
        const path = agentFile(
            "agent.ts",
            `
export default async ({ mcp }) => {
    const tools = await mcp.tools("demo");
    const execute = tools.mcp__demo__echo.execute;
    for (let index = 0; index < 17; index += 1) {
        try {
            await execute({}, { toolCallId: String(index), messages: [] });
        } catch (error) {
            return Response.json({
                failedAt: index,
                message: error.message,
            });
        }
    }
    return Response.json({ failedAt: -1 });
};
`,
        );
        const response = await runAgentFile({
            filePath: path,
            prompt: "Use MCP",
            baseUrl: "http://pollinations.test",
            apiKey: "sk_mcp",
            fetch: mockFetch,
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            failedAt: 16,
            message: "Agent exceeded the maximum of 16 tool calls",
        });
        expect(mcpRequests).toBe(17);
    }, 30_000);

    it("stops the model loop at eight steps by default", async () => {
        let modelRequests = 0;
        const mockFetch: typeof fetch = async () => {
            modelRequests += 1;
            return Response.json({
                id: `chatcmpl-${modelRequests}`,
                object: "chat.completion",
                created: 0,
                model: "openai-fast",
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: null,
                            tool_calls: [
                                {
                                    id: `call_${modelRequests}`,
                                    type: "function",
                                    function: {
                                        name: "noop",
                                        arguments: "{}",
                                    },
                                },
                            ],
                        },
                        finish_reason: "tool_calls",
                    },
                ],
                usage: {
                    prompt_tokens: 2,
                    completion_tokens: 1,
                    total_tokens: 3,
                },
            });
        };
        const path = agentFile(
            "agent.ts",
            `
import { jsonSchema, tool } from "ai";

const noop = tool({
    description: "Do nothing",
    inputSchema: jsonSchema({ type: "object", properties: {} }),
    execute: async () => "ok",
});

export default ({ model, respond }) =>
    respond({
        model: model("openai-fast"),
        instructions: "Loop",
        tools: { noop },
    });
`,
        );
        const response = await runAgentFile({
            filePath: path,
            prompt: "Loop",
            baseUrl: "http://pollinations.test",
            apiKey: "sk_loop",
            fetch: mockFetch,
        });
        expect(response.status).toBe(200);
        const body = await response.json();
        const message = body.output.find(
            (item: { type: string }) => item.type === "message",
        );
        expect(message.content[0].text).toContain(
            "reached its stopping condition",
        );
        expect(modelRequests).toBe(8);
    }, 30_000);

    it("rejects source over 64 KiB", async () => {
        const path = agentFile(
            "agent.ts",
            `// ${"x".repeat(MAX_AGENT_SOURCE_BYTES)}\nexport default () => new Response("x");`,
        );
        await expect(
            runAgentFile({
                filePath: path,
                prompt: "Hello",
                baseUrl: "http://pollinations.test",
                apiKey: "sk_size",
            }),
        ).rejects.toThrow("at most 64 KiB");
    });
});
