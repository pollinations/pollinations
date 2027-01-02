import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { COMPOSIO_ROUTER_TOOLS, MCP_SERVERS } from "@shared/registry/mcp.ts";
import { expect, it } from "vitest";
import worker from "../src/index.ts";

const FIXED_IDS = new Set(["composio", "computer"]);

type SeenRequest = {
    server: string;
    method: string | undefined;
    authorization: string | null;
    user: string | null;
};

function toolFor(server: string) {
    return {
        name: `${server}_tool`,
        description: `A tool from ${server}.`,
        inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
        },
    };
}

function jsonTools(server: string) {
    return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [toolFor(server)] },
    });
}

function installBindings(
    seen: SeenRequest[],
    options: { failOnce: Set<string> },
) {
    return Object.fromEntries(
        MCP_SERVERS.map(({ id, binding }) => [
            binding,
            {
                fetch: async (input: RequestInfo, init?: RequestInit) => {
                    const request = new Request(input, init);
                    const body = (await request
                        .clone()
                        .json()
                        .catch(() => ({}))) as { method?: string };
                    seen.push({
                        server: id,
                        method: body.method,
                        authorization: request.headers.get("authorization"),
                        user: request.headers.get("x-pollinations-user-id"),
                    });
                    // These two really do refuse a request without a user,
                    // even though their tools are fixed.
                    if (FIXED_IDS.has(id)) {
                        return Response.json(
                            { error: "Missing Pollinations user" },
                            { status: 401 },
                        );
                    }
                    if (options.failOnce.delete(id)) {
                        return new Response("Unavailable", { status: 503 });
                    }
                    return id === "exa"
                        ? new Response(
                              `event: message\ndata: ${JSON.stringify({
                                  jsonrpc: "2.0",
                                  id: 1,
                                  result: { tools: [toolFor(id)] },
                              })}\n\n`,
                              {
                                  headers: {
                                      "content-type": "text/event-stream",
                                  },
                              },
                          )
                        : jsonTools(id);
                },
            },
        ]),
    );
}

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

it("lists every server's tools without a key and reuses only complete lists", async () => {
    const seen: SeenRequest[] = [];
    const failOnce = new Set(["network"]);
    const bindings = installBindings(seen, { failOnce });

    const first = await getCatalog(bindings);
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=300");
    const firstData = (
        (await first.json()) as {
            data: {
                id: string;
                tools?: { name: string; description?: string }[];
            }[];
        }
    ).data;
    expect(firstData.map(({ id }) => id)).toEqual(
        MCP_SERVERS.map(({ id }) => id),
    );
    for (const server of firstData) {
        if (server.id === "network") {
            expect(server.tools).toBeUndefined();
            continue;
        }
        const names =
            server.id === "composio"
                ? [...COMPOSIO_ROUTER_TOOLS]
                : server.id === "computer"
                  ? ["bash", "javascript"]
                  : [`${server.id}_tool`];
        expect(server.tools?.map(({ name }) => name)).toEqual(names);
        for (const tool of server.tools ?? []) {
            expect(tool.description).toEqual(expect.any(String));
        }
    }
    const networkCalls = seen.filter(({ server }) => server === "network");
    expect(networkCalls).toHaveLength(1);
    expect(networkCalls[0]).toMatchObject({
        method: "tools/list",
        authorization: "Bearer catalog",
        user: null,
    });
    expect(
        seen.filter(
            ({ server }) => server === "composio" || server === "computer",
        ),
    ).toEqual([]);
    expect(
        seen
            .filter(({ server }) => server !== "network")
            .map(({ server }) => server)
            .sort(),
    ).toEqual(
        MCP_SERVERS.map(({ id }) => id)
            .filter((id) => id !== "network" && !FIXED_IDS.has(id))
            .sort(),
    );

    // The failed server is not cached; a second request retries only it.
    const second = await getCatalog(bindings);
    expect(second.status).toBe(200);
    const secondData = (
        (await second.json()) as {
            data: { id: string; tools?: { name: string }[] }[];
        }
    ).data;
    for (const server of secondData) {
        expect(server.tools?.length).toBeGreaterThan(0);
    }
    expect(seen.filter(({ server }) => server === "network")).toHaveLength(2);
    expect(seen).toHaveLength(MCP_SERVERS.length - FIXED_IDS.size + 1);
});
