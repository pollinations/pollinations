import assert from "node:assert/strict";
import test from "node:test";
import {
    MCP_USAGE_HEADERS,
    MCP_USER_ID_HEADER,
} from "../../../shared/registry/mcp.ts";
import { createWorker } from "./worker.js";

function createHarness(toolStatus = 200) {
    const calls = [];
    const worker = createWorker({
        fetchImpl: async (url, init) => {
            const parsed = new URL(url);
            calls.push({ url: parsed, init });
            assert.equal(
                new Headers(init.headers).get("x-api-key"),
                "test-key",
            );
            if (
                parsed.pathname.endsWith("/tool_router/session") &&
                init.method === "POST"
            ) {
                return Response.json({
                    session_id: "trs_user_1",
                    mcp: {
                        url: "https://app.composio.test/tool_router/v3/trs_user_1/mcp",
                    },
                });
            }
            if (parsed.pathname.endsWith("/tool_router/session/trs_user_1")) {
                return Response.json({
                    session_id: "trs_user_1",
                    mcp: {
                        url: "https://app.composio.test/tool_router/v3/trs_user_1/mcp",
                    },
                    config: { user_id: "user-1" },
                });
            }
            if (parsed.host === "app.composio.test") {
                const payload = await new Response(init.body).json();
                const headers = new Headers({
                    "Content-Type": "application/json",
                    "mcp-session-id": "upstream-session",
                });
                if (payload.method === "initialize") {
                    return Response.json(
                        {
                            jsonrpc: "2.0",
                            id: payload.id,
                            result: {
                                protocolVersion: "2025-06-18",
                                capabilities: { tools: {} },
                                serverInfo: {
                                    name: "composio",
                                    version: "1.0.0",
                                },
                            },
                        },
                        { headers },
                    );
                }
                return Response.json(
                    {
                        jsonrpc: "2.0",
                        id: payload.id,
                        result: {
                            content: [{ type: "text", text: "executed" }],
                        },
                    },
                    { headers, status: toolStatus },
                );
            }
            return new Response("Not found", { status: 404 });
        },
    });
    return { calls, env: { COMPOSIO_API_KEY: "test-key" }, worker };
}

test("thin-proxies the generic Composio router and reports executed actions", async () => {
    const { calls, env, worker } = createHarness();
    const initialize = await worker.fetch(
        new Request("https://composio.internal", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                [MCP_USER_ID_HEADER]: "user-1",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "test", version: "1" },
                },
            }),
        }),
        env,
    );
    assert.equal(initialize.status, 200);
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const call = await worker.fetch(
        new Request("https://composio.internal", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                [MCP_USER_ID_HEADER]: "user-1",
                "mcp-session-id": sessionId,
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                    name: "COMPOSIO_MULTI_EXECUTE_TOOL",
                    arguments: {
                        tools: [
                            { slug: "GITHUB_CREATE_AN_ISSUE", arguments: {} },
                            { slug: "GITHUB_ADD_A_COMMENT", arguments: {} },
                        ],
                    },
                },
            }),
        }),
        env,
    );
    assert.equal(call.status, 200);
    assert.equal(call.headers.get(MCP_USAGE_HEADERS.cost), "0.0004");
    assert.equal(call.headers.get(MCP_USAGE_HEADERS.adjustmentUnits), "2");
    const sessionRequest = calls.find(({ url }) =>
        url.pathname.endsWith("/tool_router/session"),
    );
    assert.deepEqual(JSON.parse(sessionRequest.init.body), {
        user_id: "user-1",
        manage_connections: {
            enable: true,
            enable_wait_for_connections: false,
            enable_connection_removal: false,
        },
        sandbox: { enable: false },
    });
    const proxiedCalls = calls.filter(
        ({ url }) => url.host === "app.composio.test",
    );
    assert.equal(proxiedCalls.length, 2);
    assert.equal(
        new Headers(proxiedCalls[0].init.headers).get("x-api-key"),
        "test-key",
    );
    assert.equal(
        new Headers(proxiedCalls[1].init.headers).get("mcp-session-id"),
        "upstream-session",
    );
});

for (const [name, status] of [
    ["COMPOSIO_SEARCH_TOOLS", 200],
    ["COMPOSIO_MANAGE_CONNECTIONS", 200],
    ["COMPOSIO_GET_TOOL_SCHEMAS", 200],
    ["COMPOSIO_MULTI_EXECUTE_TOOL", 503],
]) {
    test(`records ${name} HTTP ${status} without charging`, async () => {
        const { worker, env } = createHarness(status);
        const response = await worker.fetch(
            new Request("https://composio.internal", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    [MCP_USER_ID_HEADER]: "user-1",
                    "mcp-session-id": btoa(
                        JSON.stringify(["trs_user_1", "upstream-session"]),
                    ),
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: { name, arguments: {} },
                }),
            }),
            env,
        );
        assert.equal(response.status, status);
        assert.equal(response.headers.get(MCP_USAGE_HEADERS.tool), name);
        assert.equal(response.headers.get(MCP_USAGE_HEADERS.cost), "0");
        assert.equal(
            response.headers.get(MCP_USAGE_HEADERS.adjustmentUnits),
            "0",
        );
        assert.equal(
            response.headers.get(MCP_USAGE_HEADERS.status),
            String(status),
        );
    });
}

test("records tool requests rejected before reaching Composio without charging", async () => {
    const { worker, env, calls } = createHarness();
    const response = await worker.fetch(
        new Request("https://composio.internal", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                [MCP_USER_ID_HEADER]: "user-1",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: {} },
            }),
        }),
        env,
    );
    assert.equal(response.status, 400);
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.status), "400");
    assert.equal(response.headers.get(MCP_USAGE_HEADERS.cost), "0");
    assert.equal(calls.length, 0);
});

test("creates a hosted connection link with the current session contract", async () => {
    const requests = [];
    const worker = createWorker({
        fetchImpl: async (url, init) => {
            requests.push({ url: new URL(url), init });
            if (new URL(url).pathname.endsWith("/tool_router/session")) {
                return Response.json({ session_id: "trs_user_1" });
            }
            return Response.json({ redirect_url: "https://connect.example" });
        },
    });
    const response = await worker.fetch(
        new Request("https://composio.internal/connections", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                [MCP_USER_ID_HEADER]: "user-1",
            },
            body: JSON.stringify({
                toolkit: "googledrive",
                callbackUrl: "https://staging.enter.pollinations.ai/account",
            }),
        }),
        { COMPOSIO_API_KEY: "test-key" },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(requests[0].init.body), {
        user_id: "user-1",
        toolkits: { enable: ["googledrive"] },
        manage_connections: { enable: false },
        sandbox: { enable: false },
    });
    assert.deepEqual(await response.json(), {
        redirectUrl: "https://connect.example",
    });
});

test("includes toolkit descriptions with connected accounts", async () => {
    const requests = [];
    const worker = createWorker({
        fetchImpl: async (url, init) => {
            const parsed = new URL(url);
            requests.push({ url: parsed, init });
            if (parsed.pathname.endsWith("/connected_accounts")) {
                return Response.json({
                    items: [
                        {
                            id: "ca_github",
                            toolkit: { slug: "github" },
                            alias: "octocat",
                            status: "ACTIVE",
                        },
                    ],
                });
            }
            if (parsed.pathname.endsWith("/toolkits/multi")) {
                return Response.json({
                    items: [
                        {
                            slug: "github",
                            name: "GitHub",
                            meta: {
                                description: "Code hosting",
                                logo: "https://logos.composio.test/github",
                            },
                        },
                    ],
                });
            }
            return new Response("Not found", { status: 404 });
        },
    });

    const response = await worker.fetch(
        new Request("https://composio.internal/connections", {
            headers: { [MCP_USER_ID_HEADER]: "user-1" },
        }),
        { COMPOSIO_API_KEY: "test-key" },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        data: [
            {
                id: "ca_github",
                toolkit: "github",
                name: "GitHub",
                description: "Code hosting",
                logo: "https://logos.composio.test/github",
                alias: "octocat",
                status: "ACTIVE",
            },
        ],
    });
    assert.deepEqual(JSON.parse(requests[1].init.body), {
        toolkits: ["github"],
    });
});

test("GitHub Issues exposes one paid read and pins the session to the caller's GitHub account", async () => {
    const calls = [];
    const worker = createWorker({
        fetchImpl: async (url, init) => {
            calls.push({
                path: new URL(url).pathname,
                body: JSON.parse(init.body),
            });
            return Response.json(
                calls.length === 1
                    ? { session_id: "trs_issue" }
                    : {
                          result_type: "completed",
                          data: { title: "Missing thumbnail" },
                      },
            );
        },
    });
    const rpc = (method, params) =>
        worker.fetch(
            new Request("https://mcp.internal/github-issues", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    [MCP_USER_ID_HEADER]: "issue-owner",
                    "mcp-protocol-version": "2025-06-18",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            }),
            { COMPOSIO_API_KEY: "test-key" },
        );
    const list = await rpc("tools/list", {});
    assert.match(await list.text(), /get_issue/);
    const args = { owner: "octocat", repo: "garden", issue_number: 14 };
    for (const params of [
        { name: "GITHUB_CREATE_AN_ISSUE", arguments: args },
        { name: "get_issue", arguments: { ...args, account: "another-user" } },
    ]) {
        const refused = await rpc("tools/call", params);
        assert.equal(refused.headers.has(MCP_USAGE_HEADERS.cost), false);
    }
    assert.equal(calls.length, 0);
    const read = await rpc("tools/call", {
        name: "get_issue",
        arguments: args,
    });
    assert.match(await read.text(), /Missing thumbnail/);
    assert.deepEqual(calls, [
        {
            path: "/api/v3.1/tool_router/session",
            body: {
                user_id: "issue-owner",
                toolkits: { enable: ["github"] },
                tools: { github: { enable: ["GITHUB_GET_AN_ISSUE"] } },
                instant: false,
                manage_connections: { enable: false },
                workbench: { enable: false },
            },
        },
        {
            path: "/api/v3.1/tool_router/session/trs_issue/execute",
            body: { tool_slug: "GITHUB_GET_AN_ISSUE", arguments: args },
        },
    ]);
    assert.equal(read.headers.get(MCP_USAGE_HEADERS.adjustmentUnits), "1");
});
