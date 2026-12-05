import { agentResponsesError } from "../../../shared/agents/responses.ts";
import { readMcpResult } from "../../../shared/mcp-request.ts";
import { createCodeAgentAI } from "./code-agent-ai.ts";

function jsonError(message) {
    return Response.json({ error: { message } }, { status: 500 });
}

function createAgentContext(request, baseUrl) {
    const origin = new URL(baseUrl);
    const pollinations = (path, init = {}) => {
        const url = new URL(path instanceof Request ? path.url : path, origin);
        if (url.origin !== origin.origin) {
            throw new Error(
                "pollinations() only accepts Pollinations API URLs",
            );
        }
        const signal =
            init.signal ??
            (path instanceof Request ? path.signal : request.signal);
        return fetch(path instanceof Request ? path : url, {
            ...init,
            signal: AbortSignal.any([request.signal, signal]),
        });
    };
    const sendMcp = async (server, message, sessionHeaders = {}, signal) => {
        const response = await pollinations(
            `/mcp/${encodeURIComponent(server)}`,
            {
                method: "POST",
                headers: {
                    accept: "application/json, text/event-stream",
                    "content-type": "application/json",
                    ...sessionHeaders,
                },
                body: JSON.stringify({ jsonrpc: "2.0", ...message }),
                signal,
            },
        );
        if (!response.ok) {
            throw new Error(`MCP tool call failed (${response.status})`);
        }
        return response;
    };
    // Composio and saved servers (my/<name>) may use sessions; the other
    // hosted servers are stateless.
    const sessions = new Map();
    const initialize = async (server) => {
        const id = crypto.randomUUID();
        const response = await sendMcp(server, {
            id,
            method: "initialize",
            params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: {
                    name: "pollinations-code-agent",
                    version: "1.0.0",
                },
            },
        });
        const result = await readMcpResult(response, id);
        const sessionHeaders = {
            "mcp-protocol-version": result.protocolVersion,
        };
        const sessionId = response.headers.get("mcp-session-id");
        if (sessionId) sessionHeaders["mcp-session-id"] = sessionId;
        const initialized = await sendMcp(
            server,
            { method: "notifications/initialized" },
            sessionHeaders,
        );
        await initialized.body?.cancel();
        return sessionHeaders;
    };
    const requestMcp = async (server, method, params = {}, signal) => {
        if (typeof server !== "string") {
            throw new Error("MCP requires a server name");
        }
        let sessionHeaders = {};
        if (server === "composio" || server.startsWith("my/")) {
            if (!sessions.has(server)) sessions.set(server, initialize(server));
            sessionHeaders = await sessions.get(server);
        }
        const id = crypto.randomUUID();
        const response = await sendMcp(
            server,
            { id, method, params },
            sessionHeaders,
            signal,
        );
        return readMcpResult(response, id);
    };
    const mcp = async (server, tool, args = {}, signal) => {
        if (typeof server !== "string" || typeof tool !== "string") {
            throw new Error("mcp() requires a server and tool name");
        }
        return requestMcp(
            server,
            "tools/call",
            {
                name: tool,
                arguments: args,
            },
            signal,
        );
    };
    mcp.listTools = async (server) => {
        const result = await requestMcp(server, "tools/list");
        return result.tools;
    };
    return {
        request,
        pollinations,
        mcp,
        ...createCodeAgentAI(request, baseUrl, pollinations, mcp),
    };
}

export default function createCodeAgentWorker(agent) {
    return {
        async fetch(request, env) {
            try {
                if (typeof agent !== "function") {
                    return jsonError(
                        "Code agent must export a default function",
                    );
                }
                const response = await agent(
                    createAgentContext(request, env.POLLINATIONS_BASE_URL),
                );
                return response instanceof Response
                    ? response
                    : jsonError("Code agent must return a Response");
            } catch (error) {
                // Surface the failure like a prompt agent does: the caller's
                // status for model errors, otherwise 502 with the message.
                console.error("Code agent execution failed", error);
                return agentResponsesError(error);
            }
        },
    };
}
