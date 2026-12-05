import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import {
    COMPOSIO_TOOL_CALL_COST,
    COMPOSIO_TOOL_CALL_PRICE,
    MCP_USER_GITHUB_HEADER,
    MCP_USER_ID_HEADER,
} from "../../../shared/registry/mcp.ts";

const COMPOSIO_API_URL = "https://backend.composio.dev/api/v3.1";
const COMPOSIO_TOOL_CALL_RATE = "composio.tool_call.v1";

class ComposioFailure extends Error {
    constructor(status, message, cost = 0) {
        super(message);
        this.status = status;
        this.cost = cost;
    }
}

function requireUserId(request) {
    const userId = request.headers.get(MCP_USER_ID_HEADER);
    if (!userId) throw new ComposioFailure(401, "Missing Pollinations user");
    return userId;
}

async function callComposio(path, env, fetchImpl, init = {}) {
    if (!env.COMPOSIO_API_KEY) {
        throw new ComposioFailure(500, "Composio API key is not configured");
    }
    const headers = new Headers(init.headers);
    headers.set("x-api-key", env.COMPOSIO_API_KEY);
    if (init.body) headers.set("Content-Type", "application/json");
    let response;
    try {
        response = await fetchImpl(`${COMPOSIO_API_URL}${path}`, {
            ...init,
            headers,
        });
    } catch {
        throw new ComposioFailure(502, "Composio request failed");
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
        const error = body?.error;
        throw new ComposioFailure(
            response.status >= 500 ? 502 : response.status,
            body?.message ||
                (typeof error === "string" ? error : error?.message) ||
                `Composio returned HTTP ${response.status}`,
        );
    }
    return body;
}

async function listConnections(userId, env, fetchImpl) {
    const params = new URLSearchParams({
        user_ids: userId,
        statuses: "ACTIVE",
        limit: "100",
    });
    const body = await callComposio(
        `/connected_accounts?${params}`,
        env,
        fetchImpl,
    );
    const accounts = Array.isArray(body?.items) ? body.items : [];
    const toolkitSlugs = [
        ...new Set(accounts.map((account) => account.toolkit?.slug)),
    ].filter(Boolean);
    if (toolkitSlugs.length === 0) return [];

    const toolkitBody = await callComposio("/toolkits/multi", env, fetchImpl, {
        method: "POST",
        body: JSON.stringify({ toolkits: toolkitSlugs }),
    });
    const toolkitsBySlug = new Map(
        (Array.isArray(toolkitBody?.items) ? toolkitBody.items : []).map(
            (toolkit) => [toolkit.slug, toolkit],
        ),
    );
    return accounts.map((account) =>
        connectionSummary(account, toolkitsBySlug.get(account.toolkit?.slug)),
    );
}

function connectionSummary(account, toolkit) {
    return {
        id: account.id,
        toolkit: account.toolkit?.slug,
        name: toolkit?.name || null,
        description: toolkit?.meta?.description || "",
        logo: toolkit?.meta?.logo || null,
        alias: account.alias || null,
        status: account.status,
    };
}

async function listToolkits(search, env, fetchImpl) {
    const params = new URLSearchParams({
        managed_by: "composio",
        sort_by: "usage",
        limit: search ? "8" : "10",
    });
    if (search) params.set("search", search);
    const body = await callComposio(`/toolkits?${params}`, env, fetchImpl);
    const items = Array.isArray(body?.items) ? body.items : [];
    return items
        .filter((toolkit) => !toolkit.no_auth)
        .map((toolkit) => ({
            slug: toolkit.slug,
            name: toolkit.name,
            description: toolkit.meta?.description || "",
            logo: toolkit.meta?.logo || null,
        }));
}

function createSession(
    userId,
    toolkits,
    env,
    fetchImpl,
    manageConnections = false,
) {
    const config = {
        user_id: userId,
        manage_connections: manageConnections
            ? {
                  enable: true,
                  enable_wait_for_connections: false,
                  enable_connection_removal: false,
              }
            : { enable: false },
        sandbox: { enable: false },
    };
    if (toolkits.length) config.toolkits = { enable: toolkits };
    return callComposio("/tool_router/session", env, fetchImpl, {
        method: "POST",
        body: JSON.stringify(config),
    });
}

// A separate stateless MCP surface. Only the server chooses the action,
// account scope and session. The model supplies issue coordinates.
async function githubIssues(request, userId, env, fetchImpl) {
    const toolSlug = "GITHUB_GET_AN_ISSUE";
    let receipt;
    const response = await createMcpHandler(
        () => {
            const server = new McpServer({
                name: "github-issues",
                version: "1.0.0",
            });
            server.registerTool(
                "get_issue",
                {
                    description:
                        "Read a GitHub issue by owner, repository and issue number.",
                    annotations: { readOnlyHint: true },
                    inputSchema: z.strictObject({
                        owner: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/),
                        repo: z
                            .string()
                            .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
                            .refine((value) => value !== "." && value !== ".."),
                        issue_number: z.number().int().positive(),
                    }),
                },
                async (args) => {
                    const session = await callComposio(
                        "/tool_router/session",
                        env,
                        fetchImpl,
                        {
                            method: "POST",
                            body: JSON.stringify({
                                user_id: userId,
                                toolkits: { enable: ["github"] },
                                tools: { github: { enable: [toolSlug] } },
                                instant: false,
                                manage_connections: { enable: false },
                                workbench: { enable: false },
                            }),
                        },
                    );
                    if (!session?.session_id)
                        throw new Error("Could not start the GitHub session.");
                    const result = await callComposio(
                        `/tool_router/session/${encodeURIComponent(session.session_id)}/execute`,
                        env,
                        fetchImpl,
                        {
                            method: "POST",
                            body: JSON.stringify({
                                tool_slug: toolSlug,
                                arguments: args,
                            }),
                        },
                    );
                    const success = result?.result_type === "completed";
                    // Blocked and approval-required actions did not execute.
                    if (success || result?.result_type === "failed") {
                        receipt = {
                            tool: "get_issue",
                            status: success ? 200 : 422,
                            cost: COMPOSIO_TOOL_CALL_COST,
                            adjustmentId: COMPOSIO_TOOL_CALL_RATE,
                            adjustmentUnits: 1,
                        };
                    }
                    return {
                        isError: !success,
                        content: [
                            {
                                type: "text",
                                text: success
                                    ? JSON.stringify(result.data)
                                    : "Could not read the issue. Check the issue number and your GitHub connection in Account → Connected Apps.",
                            },
                        ],
                    };
                },
            );
            return server;
        },
        { legacy: "stateless" },
    ).fetch(request);
    // The handler can stream. Wait for execution before attaching its receipt.
    const body = await response.arrayBuffer();
    return withMcpUsageHeaders(
        new Response(body.byteLength ? body : null, response),
        receipt,
    );
}

async function createConnectionLink(
    userId,
    toolkit,
    callbackUrl,
    env,
    fetchImpl,
) {
    const session = await createSession(userId, [toolkit], env, fetchImpl);
    return callComposio(
        `/tool_router/session/${encodeURIComponent(session.session_id)}/link`,
        env,
        fetchImpl,
        {
            method: "POST",
            body: JSON.stringify({
                toolkit,
                callback_url: callbackUrl,
            }),
        },
    );
}

async function deleteConnection(userId, connectionId, env, fetchImpl) {
    const params = new URLSearchParams({
        user_ids: userId,
        connected_account_ids: connectionId,
    });
    const body = await callComposio(
        `/connected_accounts?${params}`,
        env,
        fetchImpl,
    );
    if (!body?.items?.some((account) => account.id === connectionId)) {
        throw new ComposioFailure(404, "Connection not found");
    }
    await callComposio(
        `/connected_accounts/${encodeURIComponent(connectionId)}`,
        env,
        fetchImpl,
        { method: "DELETE" },
    );
}

function encodeSession(sessionId, transportSessionId) {
    return btoa(JSON.stringify([sessionId, transportSessionId || null]))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
}

function decodeSession(value) {
    try {
        const encoded = value.replaceAll("-", "+").replaceAll("_", "/");
        const [sessionId, transportSessionId] = JSON.parse(
            atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=")),
        );
        if (typeof sessionId !== "string") throw new Error();
        return {
            sessionId,
            transportSessionId:
                typeof transportSessionId === "string"
                    ? transportSessionId
                    : undefined,
        };
    } catch {
        throw new ComposioFailure(400, "Invalid MCP session");
    }
}

async function createRouterSession(userId, env, fetchImpl) {
    return createSession(userId, [], env, fetchImpl, true);
}

async function loadRouterSession(userId, sessionId, env, fetchImpl) {
    const session = await callComposio(
        `/tool_router/session/${encodeURIComponent(sessionId)}`,
        env,
        fetchImpl,
    );
    if (session?.config?.user_id !== userId) {
        throw new ComposioFailure(403, "MCP session belongs to another user");
    }
    return session;
}

function routerUsage(payload, status) {
    if (payload?.method !== "tools/call" || !payload.params?.name) {
        return undefined;
    }
    const tools = payload.params.arguments?.tools;
    const billable =
        payload.params.name === "COMPOSIO_MULTI_EXECUTE_TOOL" &&
        status >= 200 &&
        status < 300;
    const units = billable
        ? Array.isArray(tools)
            ? Math.max(1, tools.length)
            : 1
        : 0;
    return {
        cost: units * COMPOSIO_TOOL_CALL_PRICE,
        tool: payload.params.name,
        status,
        adjustmentId: COMPOSIO_TOOL_CALL_RATE,
        adjustmentUnits: units,
    };
}

async function proxyRouter(request, userId, payload, env, fetchImpl) {
    const incomingSession = request.headers.get("mcp-session-id");
    let session;
    let transportSessionId;
    if (payload?.method === "initialize") {
        session = await createRouterSession(userId, env, fetchImpl);
    } else {
        if (!incomingSession) {
            throw new ComposioFailure(400, "Missing MCP session");
        }
        const decoded = decodeSession(incomingSession);
        session = await loadRouterSession(
            userId,
            decoded.sessionId,
            env,
            fetchImpl,
        );
        transportSessionId = decoded.transportSessionId;
    }
    if (!session?.session_id || !session?.mcp?.url) {
        throw new ComposioFailure(502, "Composio session has no MCP endpoint");
    }

    const headers = new Headers(request.headers);
    headers.set("x-api-key", env.COMPOSIO_API_KEY);
    headers.delete(MCP_USER_ID_HEADER);
    headers.delete(MCP_USER_GITHUB_HEADER);
    if (transportSessionId) {
        headers.set("mcp-session-id", transportSessionId);
    } else {
        headers.delete("mcp-session-id");
    }
    let response;
    try {
        response = await fetchImpl(session.mcp.url, {
            method: request.method,
            headers,
            body:
                request.method === "GET" || request.method === "HEAD"
                    ? undefined
                    : request.body,
            redirect: "manual",
        });
    } catch {
        throw new ComposioFailure(502, "Composio MCP request failed");
    }
    const result = new Response(response.body, response);
    result.headers.set(
        "mcp-session-id",
        encodeSession(
            session.session_id,
            response.headers.get("mcp-session-id") || transportSessionId,
        ),
    );
    return result;
}

function jsonError(error) {
    const failure =
        error instanceof ComposioFailure
            ? error
            : new ComposioFailure(500, "Connected apps request failed");
    return Response.json(
        { error: "connected_apps_error", message: failure.message },
        { status: failure.status },
    );
}

async function handleManagement(request, userId, env, fetchImpl) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/connections") {
        const connections = await listConnections(userId, env, fetchImpl);
        // An active-account snapshot, not a count of completed auth flows.
        console.info({
            event: "composio.connections_listed",
            userId,
            toolkits: connections.map(({ toolkit }) => toolkit),
        });
        return Response.json({ data: connections });
    }
    if (request.method === "GET" && url.pathname === "/toolkits") {
        return Response.json({
            data: await listToolkits(
                url.searchParams.get("search") || "",
                env,
                fetchImpl,
            ),
        });
    }
    if (request.method === "POST" && url.pathname === "/connections") {
        const body = await request.json();
        const link = await createConnectionLink(
            userId,
            body.toolkit,
            body.callbackUrl,
            env,
            fetchImpl,
        );
        console.info({
            event: "composio.connection_link_created",
            userId,
            toolkit: body.toolkit,
        });
        return Response.json({ redirectUrl: link.redirect_url });
    }
    const connectionMatch = url.pathname.match(/^\/connections\/([^/]+)$/);
    if (request.method === "DELETE" && connectionMatch) {
        await deleteConnection(
            userId,
            decodeURIComponent(connectionMatch[1]),
            env,
            fetchImpl,
        );
        return new Response(null, { status: 204 });
    }
    return new Response("Not found", { status: 404 });
}

export function createWorker({ fetchImpl }) {
    return {
        async fetch(request, env) {
            const startedAt = Date.now();
            let userId;
            let payload;
            let response;
            try {
                userId = requireUserId(request);
                const url = new URL(request.url);
                if (url.pathname === "/github-issues") {
                    return await githubIssues(request, userId, env, fetchImpl);
                }
                if (url.pathname !== "/") {
                    return await handleManagement(
                        request,
                        userId,
                        env,
                        fetchImpl,
                    );
                }
                payload = await request
                    .clone()
                    .json()
                    .catch(() => null);
                response = await proxyRouter(
                    request,
                    userId,
                    payload,
                    env,
                    fetchImpl,
                );
            } catch (error) {
                response = jsonError(error);
                console.info({
                    event: "composio.request_failed",
                    userId,
                    route: new URL(request.url).pathname,
                    httpStatus: response.status,
                });
            }
            const usage = routerUsage(payload, response.status);
            if (usage) {
                // Keep tool discovery and auth visible without billing them.
                // HTTP status is transport status; Composio's execution logs
                // retain tool-level results, including errors inside HTTP 200.
                console.info({
                    event: "composio.tool_call",
                    userId,
                    tool: usage.tool,
                    httpStatus: response.status,
                    durationMs: Date.now() - startedAt,
                });
            }
            return withMcpUsageHeaders(response, usage);
        },
    };
}
