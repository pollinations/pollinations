import { env, SELF } from "cloudflare:test";
import * as schema from "@shared/db/better-auth.ts";
import { myMcpServer } from "@shared/db/my-mcp-servers.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { expect, onTestFinished } from "vitest";
import { test } from "../fixtures.ts";

const URL_BASE = "http://localhost:3000/api/account/mcp-servers";

// A stateful Streamable HTTP server: a session from initialize, tools as SSE.
function mockUserMcpServer() {
    const state = { requests: [] as Request[] };
    const handler = async (request: Request) => {
        state.requests.push(request.clone());
        const message = (await request.json()) as {
            id?: number;
            method: string;
        };
        if (message.method === "initialize") {
            return Response.json(
                {
                    jsonrpc: "2.0",
                    id: message.id,
                    result: { protocolVersion: "2025-06-18" },
                },
                { headers: { "mcp-session-id": "s1" } },
            );
        }
        if (message.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
        }
        const result = {
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: [{ name: "search_docs", description: "Search" }] },
        };
        // The stream stays open after the result, which servers may do.
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        `event: message\ndata: ${JSON.stringify(result)}\n\n`,
                    ),
                );
            },
        });
        return new Response(body, {
            headers: { "content-type": "text/event-stream" },
        });
    };
    return {
        state,
        handlerMap: { "mcp.example.com": handler },
        reset: () => {
            state.requests = [];
        },
    };
}

test("saves a server after it lists its tools, never returns its header value, and deletes it", async ({
    accountToken,
}) => {
    const server = mockUserMcpServer();
    await createFetchMock({ server }).enable("server");
    onTestFinished(teardownFetchMock);
    const headers = {
        Authorization: `Bearer ${accountToken}`,
        "Content-Type": "application/json",
    };

    const saved = await SELF.fetch(URL_BASE, {
        method: "POST",
        headers,
        body: JSON.stringify({
            name: "docs",
            url: "https://mcp.example.com/mcp",
            header: { name: "Authorization", value: "Bearer secret-value" },
        }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
        name: "docs",
        headerName: "Authorization",
        tools: [{ name: "search_docs", description: "Search" }],
    });
    expect(
        server.state.requests.map((request) => [
            request.headers.get("authorization"),
            request.headers.get("mcp-session-id"),
        ]),
    ).toEqual([
        ["Bearer secret-value", null],
        ["Bearer secret-value", "s1"],
        ["Bearer secret-value", "s1"],
    ]);

    const listed = await SELF.fetch(URL_BASE, { headers });
    const listText = await listed.text();
    expect(listText).not.toContain("secret-value");
    expect(JSON.parse(listText)).toEqual({
        data: [
            {
                name: "docs",
                url: "https://mcp.example.com/mcp",
                headerName: "Authorization",
                mcpUrl: expect.stringMatching(/\/mcp\/my\/docs$/),
            },
        ],
    });

    const deleted = await SELF.fetch(`${URL_BASE}/docs`, {
        method: "DELETE",
        headers,
    });
    expect(deleted.status).toBe(204);
    expect(await (await SELF.fetch(URL_BASE, { headers })).json()).toEqual({
        data: [],
    });
});

test.for([
    "http://mcp.example.com/mcp",
    "https://127.0.0.1/mcp",
    "https://8.8.8.8/mcp",
    "https://mcp.example.com:8443/mcp",
    "https://gen.pollinations.ai/mcp/my/docs",
    "https://gen.pollinations.ai./mcp/my/docs",
    "https://gen.myceli.ai/mcp/my/docs",
    "https://app.pollinations.app/mcp",
    "https://metadata/computeMetadata",
])("refuses to save %s without calling it", async (url, { accountToken }) => {
    const server = mockUserMcpServer();
    await createFetchMock({ server }).enable("server");
    onTestFinished(teardownFetchMock);
    const response = await SELF.fetch(URL_BASE, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accountToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "docs", url }),
    });
    expect(response.status).toBe(400);
    expect(server.state.requests).toHaveLength(0);
});

test("keeps saved servers out of agents others can call, however they are shared", async ({
    accountToken,
}) => {
    const db = drizzle(env.DB);
    // An allowlisted publisher, so only the saved server stops publication.
    await db
        .update(schema.user)
        .set({ githubId: 36901823 })
        .where(eq(schema.user.githubUsername, "testuser"));
    const [user] = await db
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.githubUsername, "testuser"));
    await db.insert(myMcpServer).values({
        userId: user.id,
        name: "docs",
        url: "https://mcp.example.com/mcp",
        createdAt: new Date(),
    });
    const headers = {
        Authorization: `Bearer ${accountToken}`,
        "Content-Type": "application/json",
    };
    const create = (name: string, visibility: string, mcpServers: string[]) =>
        SELF.fetch("http://localhost:3000/api/account/agents", {
            method: "POST",
            headers,
            body: JSON.stringify({
                name,
                title: "Docs agent",
                systemPrompt: "Answer from the docs.",
                baseModel: "openai",
                mcpServers,
                visibility,
            }),
        });

    for (const visibility of ["public", "unlisted"]) {
        const shared = await create(`docs-${visibility}`, visibility, [
            "my/docs",
        ]);
        expect(shared.status).toBe(400);
    }
    const created = await create("docs-private", "private", ["my/docs"]);
    expect(created.status).toBe(200);
    const { id } = await created.json<{ id: string }>();
    for (const visibility of ["public", "unlisted"]) {
        const shared = await SELF.fetch(
            `http://localhost:3000/api/account/my-models/${id}/update`,
            {
                method: "POST",
                headers,
                body: JSON.stringify({ visibility }),
            },
        );
        expect(shared.status).toBe(400);
        expect(await shared.text()).toContain("my/");
    }

    // A queued publication counts as public too.
    const plain = await create("docs-plain", "private", []);
    const plainId = (await plain.json<{ id: string }>()).id;
    const queued = await SELF.fetch(
        `http://localhost:3000/api/account/my-models/${plainId}/update`,
        {
            method: "POST",
            headers,
            body: JSON.stringify({ visibility: "public" }),
        },
    );
    expect(queued.status).toBe(200);
    const patched = await SELF.fetch(
        `http://localhost:3000/api/account/agents/${plainId}`,
        {
            method: "PATCH",
            headers,
            body: JSON.stringify({ mcpServers: ["my/docs"] }),
        },
    );
    expect(patched.status).toBe(400);
});
