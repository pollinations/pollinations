import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { MCP_SERVERS } from "@shared/registry/mcp.ts";
import { expect, it } from "vitest";
import worker from "../src/index.ts";

const TOOL = {
    name: "echo",
    description: "Echo the input.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

async function getCatalog(bindings: Record<string, unknown>) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/mcp"),
        { ...env, ...bindings },
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}

it("lists each server's tools in the public catalog without a key", async () => {
    const requests: Request[] = [];
    const bindings = Object.fromEntries(
        MCP_SERVERS.map(({ binding, id }) => [
            binding,
            {
                fetch: async (input: RequestInfo, init?: RequestInit) => {
                    const request = new Request(input, init);
                    requests.push(request);
                    const result = { tools: [{ ...TOOL, name: id }] };
                    // Servers answer as JSON or as one SSE event.
                    return id === "exa"
                        ? new Response(
                              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`,
                              {
                                  headers: {
                                      "content-type": "text/event-stream",
                                  },
                              },
                          )
                        : Response.json({ jsonrpc: "2.0", id: 1, result });
                },
            },
        ]),
    );
    const response = await getCatalog(bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    const { data } = (await response.json()) as {
        data: { id: string; tools: unknown[] }[];
    };
    expect(data.map(({ id }) => id)).toEqual(MCP_SERVERS.map(({ id }) => id));
    for (const server of data) {
        expect(server.tools).toEqual([{ ...TOOL, name: server.id }]);
    }
    expect(await requests[0].json()).toMatchObject({ method: "tools/list" });
});
