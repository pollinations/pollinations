import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import {
    COMPOSIO_TOOL_CALL_PRICE,
    MCP_USER_GITHUB_HEADER,
    MCP_USER_ID_HEADER,
} from "../../../shared/registry/mcp.ts";

const COMPOSIO_API_URL = "https://backend.composio.dev/api/v3.1";
const COMPOSIO_TOOL_CALL_RATE = "composio.tool_call.v1";
// The most actions one multi-execute call is billed for. Composio's own UI
// batches a few actions; everything past this cap still runs upstream but is
// not billed to the platform or the caller beyond it.
const MAX_MULTI_EXECUTE_TOOLS = 25;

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
    // One multi-execute call is a handful of actions. The units are also the
    // bill, so without a cap one request fans a caller-chosen count of
    // Composio actions onto the platform key.
    const units = billable
        ? Array.isArray(tools)
            ? Math.min(Math.max(1, tools.length), MAX_MULTI_EXECUTE_TOOLS)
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

/**
 * The tool names the platform's Composio surface defines. The hosted tool
 * router answers other names too (REMOTE_BASH, REMOTE_WORKBENCH, per-app
 * tools once an app is connected), and those execute under the platform's
 * Composio key — so anything outside this set is refused before proxying
 * instead of settled at zero. Only MULTI_EXECUTE executes connected apps,
 * and it keeps its per-tool billing as it is.
 */
const PROXIED_TOOLS = new Set([
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_GET_TOOL_SCHEMAS",
    "COMPOSIO_MANAGE_CONNECTIONS",
]);

async function proxyRouter(request, userId, payload, env, fetchImpl) {
    if (payload?.method === "tools/call") {
        const name = payload.params?.name;
        if (typeof name !== "string" || !PROXIED_TOOLS.has(name)) {
            throw new ComposioFailure(400, "Unknown Composio tool");
        }
    }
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
