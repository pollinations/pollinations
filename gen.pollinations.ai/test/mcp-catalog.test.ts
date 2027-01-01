import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import {
    COMPOSIO_ROUTER_TOOLS,
    FIXED_MCP_CATALOG_TOOLS,
    MCP_SERVERS,
} from "@shared/registry/mcp.ts";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

const TOOL = {
    name: "echo",
    description: "Echo the input.",
    inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
    },
};

type Stub = (request: Request) => Promise<Response> | Response;
type CatalogEntry = {
    id: string;
    tools?: { name: string; inputSchema: Record<string, unknown> }[];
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

function bindingsFor(overrides: Partial<Record<string, Stub>> = {}) {
    const requests: { id: string; request: Request }[] = [];
    const bindings = Object.fromEntries(
        MCP_SERVERS.map(({ binding, id }) => [
            binding,
            {
                fetch: async (input: RequestInfo, init?: RequestInit) => {
                    const request = new Request(input, init);
                    requests.push({ id, request });
                    const stub = overrides[id];
                    if (stub) return stub(request);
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
    return { bindings, requests };
}

// The tool-list cache is module-level and shared across these tests, so the
// cold-cache cases run first, on servers nothing has listed yet: a hanging
// `news`, then a failing `news` that recovers. Later tests reuse the lists
// those calls cached.
describe("GET /mcp tool catalog", () => {
    it("times out a hanging server instead of holding up the catalog", {
        timeout: 20_000,
    }, async () => {
        const { bindings } = bindingsFor({
            // Hangs until the caller's signal aborts it, like a stuck server.
            news: (request) =>
                new Promise<Response>((_resolve, reject) => {
                    request.signal.addEventListener(
                        "abort",
                        () => reject(new DOMException("aborted", "AbortError")),
                        { once: true },
                    );
                }),
        });
        const response = await getCatalog(bindings);
        expect(response.status).toBe(200);
        const { data } = (await response.json()) as {
            data: CatalogEntry[];
        };
        expect(data.find(({ id }) => id === "news")?.tools).toBeUndefined();
        expect(response.headers.get("Cache-Control")).toBe("no-store");
    });

    it("does not cache a failed list and retries it next time", async () => {
        let newsCalls = 0;
        const { bindings } = bindingsFor({
            news: () => {
                newsCalls += 1;
                return newsCalls === 1
                    ? new Response("boom", { status: 500 })
                    : Response.json({
                          jsonrpc: "2.0",
                          id: 1,
                          result: { tools: [{ ...TOOL, name: "news" }] },
                      });
            },
        });
        const first = await getCatalog(bindings);
        expect(first.headers.get("Cache-Control")).toBe("no-store");
        const firstData = (await first.json()) as { data: CatalogEntry[] };
        expect(
            firstData.data.find(({ id }) => id === "news")?.tools,
        ).toBeUndefined();
        const second = await getCatalog(bindings);
        expect(newsCalls).toBe(2);
        expect(second.headers.get("Cache-Control")).toBe("public, max-age=300");
        const secondData = (await second.json()) as { data: CatalogEntry[] };
        expect(secondData.data.find(({ id }) => id === "news")?.tools).toEqual([
            { ...TOOL, name: "news" },
        ]);
    });

    it("lists each server's own tools without a key and stays cacheable", async () => {
        const { bindings, requests } = bindingsFor();
        const response = await getCatalog(bindings);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe(
            "public, max-age=300",
        );
        const { data } = (await response.json()) as { data: CatalogEntry[] };
        expect(data.map(({ id }) => id)).toEqual(
            MCP_SERVERS.map(({ id }) => id),
        );
        for (const server of data) {
            expect(server.tools?.length).toBeGreaterThan(0);
            for (const tool of server.tools ?? []) {
                expect(tool.inputSchema).toMatchObject({ type: "object" });
            }
        }
        const live = data.find(({ id }) => id === "pollinations");
        expect(live?.tools).toEqual([{ ...TOOL, name: "pollinations" }]);
        const exa = data.find(({ id }) => id === "exa");
        expect(exa?.tools).toEqual([{ ...TOOL, name: "exa" }]);
        // Earlier tests may have warmed the cache, so only assert on a
        // request this call actually made.
        const asked = requests.find(({ id }) => id === "pollinations");
        if (asked) {
            expect(await asked.request.clone().json()).toMatchObject({
                method: "tools/list",
            });
        }
        expect(
            requests.some(({ request }) =>
                request.headers.has("authorization"),
            ),
        ).toBe(false);
    });

    it("lists computer and composio from fixed definitions when they refuse", async () => {
        const refuse = () =>
            new Response("Missing Pollinations user", { status: 401 });
        const { bindings, requests } = bindingsFor({
            computer: refuse,
            composio: refuse,
        });
        const response = await getCatalog(bindings);
        expect(response.status).toBe(200);
        const { data } = (await response.json()) as { data: CatalogEntry[] };
        for (const id of ["computer", "composio"] as const) {
            const entry = data.find((server) => server.id === id);
            expect(entry?.tools).toEqual(FIXED_MCP_CATALOG_TOOLS[id]);
            expect(requests.some(({ id: asked }) => asked === id)).toBe(false);
        }
        expect(
            data
                .find(({ id }) => id === "computer")
                ?.tools?.map(({ name }) => name),
        ).toEqual(["bash", "javascript"]);
        expect(
            new Set(
                data
                    .find(({ id }) => id === "composio")
                    ?.tools?.map(({ name }) => name),
            ),
        ).toEqual(COMPOSIO_ROUTER_TOOLS);
        expect(response.headers.get("Cache-Control")).toBe(
            "public, max-age=300",
        );
    });

    it("still requires a key for a server endpoint", async () => {
        const { bindings } = bindingsFor();
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/mcp/pollinations", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/list",
                }),
            }),
            { ...env, ...bindings },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(401);
    });
});
