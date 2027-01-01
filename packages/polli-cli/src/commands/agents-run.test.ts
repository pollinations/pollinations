import { describe, expect, it, vi } from "vitest";
import { CODE_AGENT_LIMITS, createLocalAgentContext } from "./agents-run.js";

describe("createLocalAgentContext", () => {
    it("defaults maxSteps to 8", () => {
        const ctx = createLocalAgentContext(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                body: JSON.stringify({ input: "hi" }),
            }),
            { baseUrl: "https://gen.pollinations.ai", apiKey: "sk_test" },
        );
        expect(ctx.limits.steps).toBe(CODE_AGENT_LIMITS.defaultMaxSteps);
        expect(ctx.limits.steps).toBe(8);
    });

    it("rejects non-Pollinations URLs in pollinations()", async () => {
        const ctx = createLocalAgentContext(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                body: JSON.stringify({ input: "hi" }),
            }),
            {
                baseUrl: "https://gen.pollinations.ai",
                apiKey: "sk_test",
                fetchImpl: vi.fn(),
            },
        );
        await expect(
            ctx.pollinations("https://example.com/steal"),
        ).rejects.toThrow("only accepts Pollinations API URLs");
    });

    it("enforces the 64 outgoing request limit", async () => {
        const fetchImpl = vi.fn(
            async () => new Response("{}", { status: 200 }),
        );
        const ctx = createLocalAgentContext(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                body: JSON.stringify({ input: "hi" }),
            }),
            {
                baseUrl: "https://gen.pollinations.ai",
                apiKey: "sk_test",
                fetchImpl,
            },
        );

        for (let i = 0; i < 64; i++) {
            await ctx.pollinations("/v1/models");
        }
        await expect(ctx.pollinations("/v1/models")).rejects.toThrow(
            "maximum of 64 outgoing requests",
        );
    });

    it("enforces the 16 mcp.tools() call limit", async () => {
        const fetchImpl = vi.fn(async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as {
                id: string;
                method: string;
            };
            if (body.method === "tools/list") {
                return new Response(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: {
                            tools: [
                                {
                                    name: "ping",
                                    description: "ping tool",
                                    inputSchema: { type: "object" },
                                },
                            ],
                        },
                    }),
                    {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    },
                );
            }
            return new Response(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: { ok: true },
                }),
                {
                    status: 200,
                    headers: { "content-type": "application/json" },
                },
            );
        });

        const ctx = createLocalAgentContext(
            new Request("https://gen.pollinations.ai/v1/responses", {
                method: "POST",
                body: JSON.stringify({ input: "hi" }),
            }),
            {
                baseUrl: "https://gen.pollinations.ai",
                apiKey: "sk_test",
                fetchImpl,
            },
        );

        const tools = await ctx.mcp.tools("demo");
        const ping = tools.mcp__demo__ping;
        for (let i = 0; i < 16; i++) {
            await ping.execute({});
        }
        await expect(ping.execute({})).rejects.toThrow(
            "maximum of 16 tool calls",
        );
    });
});
