// A small client for Pollinations' hosted MCP servers
// (https://gen.pollinations.ai/mcp/<id>), used to render tables, diagrams and
// math after the agent has answered. Streamable HTTP, JSON-RPC: initialize,
// then tools/call, with the reply as JSON or as one server-sent event.

const PROTOCOL = "2025-06-18";

async function rpc(url, headers, body, fetchImpl) {
    const response = await fetchImpl(url, {
        method: "POST",
        headers: {
            ...headers,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
        throw new Error(
            `MCP HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
        );
    if (body.id === undefined) return { response };
    const text = await response.text();
    const json = response.headers.get("content-type")?.includes("event-stream")
        ? text
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => JSON.parse(line.slice(5)))
              .find((message) => message.id === body.id)
        : JSON.parse(text);
    if (!json) throw new Error("MCP reply missing");
    if (json.error) throw new Error(json.error.message);
    return { response, result: json.result };
}

/** `server("visuals")("renderTable", args)` -> the tool result's content. */
export function mcpServer({ baseUrl, apiKey, fetch: fetchImpl = fetch }) {
    return (id) => async (name, args) => {
        const url = `${baseUrl.replace(/\/+$/, "")}/mcp/${id}`;
        const headers = { Authorization: `Bearer ${apiKey}` };
        const { response } = await rpc(
            url,
            headers,
            {
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: PROTOCOL,
                    capabilities: {},
                    clientInfo: { name: "polli", version: "1" },
                },
            },
            fetchImpl,
        );
        const session = response.headers.get("mcp-session-id");
        if (session) headers["Mcp-Session-Id"] = session;
        headers["MCP-Protocol-Version"] = PROTOCOL;
        await rpc(
            url,
            headers,
            { jsonrpc: "2.0", method: "notifications/initialized" },
            fetchImpl,
        );
        const { result } = await rpc(
            url,
            headers,
            {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name, arguments: args },
            },
            fetchImpl,
        );
        if (result.isError)
            throw new Error(result.content?.[0]?.text ?? "tool failed");
        return result.content;
    };
}

/** The hosted PNG url a visuals tool returned as {"url": "..."} text. */
export function imageUrl(content) {
    const text = content.find((part) => part.type === "text")?.text;
    const url = text && JSON.parse(text).url;
    if (typeof url !== "string") throw new Error("no image url in tool result");
    return url;
}

/** The three callbacks media.js renderVisuals() wants. */
export function visualRenderers(call) {
    const url = async (name, args) => imageUrl(await call(name, args));
    return {
        renderTable: (table) => url("renderTable", table),
        renderDiagram: (source) => url("renderDiagram", { source }),
        renderMath: (math) => url("renderMath", math),
    };
}
