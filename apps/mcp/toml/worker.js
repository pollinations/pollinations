import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { parse, stringify } from "smol-toml";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;
const MAX_ERROR_CHARS = 1000;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function errorMessage(error, fallback) {
    const message = error instanceof Error ? error.message : fallback;
    return message.length > MAX_ERROR_CHARS
        ? `${message.slice(0, MAX_ERROR_CHARS)}…`
        : message;
}

function errorPosition(error) {
    if (typeof error?.line === "number") {
        return {
            line: error.line,
            column: typeof error.column === "number" ? error.column : null,
        };
    }
    const match = /line (\d+).*?column (\d+)/i.exec(error?.message ?? "");
    if (match) {
        return { line: Number(match[1]), column: Number(match[2]) };
    }
    return { line: null, column: null };
}

function validateToml(text) {
    try {
        const value = parse(text);
        return { ok: true, value };
    } catch (error) {
        const position = errorPosition(error);
        return {
            ok: false,
            error: errorMessage(error, "Invalid TOML document"),
            ...position,
        };
    }
}

function buildServer() {
    const server = new McpServer(
        { name: "toml-mcp", title: "TOML Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "toml_validate",
        {
            description:
                "Validate a TOML 1.0 document and return its top-level keys, or the parse error with line and column.",
            inputSchema: z.object({ toml: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ toml }) => {
            const result = validateToml(toml);
            if (!result.ok) {
                return json({
                    valid: false,
                    error: result.error,
                    line: result.line ?? null,
                    column: result.column ?? null,
                });
            }
            return json({ valid: true, keys: Object.keys(result.value) });
        },
    );

    server.registerTool(
        "toml_to_json",
        {
            description:
                "Parse a TOML 1.0 document into its JSON value. Datetimes are serialized as ISO 8601 strings and inf/nan floats as null.",
            inputSchema: z.object({ toml: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ toml }) => {
            const result = validateToml(toml);
            if (!result.ok) return json({ error: result.error });
            return json({ json: result.value });
        },
    );

    server.registerTool(
        "json_to_toml",
        {
            description:
                "Serialize a JSON object as TOML 1.0. The top-level JSON value must be an object; arrays of objects become [[array_of_tables]].",
            inputSchema: z.object({ json: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ json: text }) => {
            let value;
            try {
                value = JSON.parse(text);
            } catch (error) {
                return json({ error: errorMessage(error, "Invalid JSON") });
            }
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
                return json({ error: "Top-level JSON value must be an object" });
            }
            try {
                return json({ toml: stringify(value) });
            } catch (error) {
                return json({ error: errorMessage(error, "Cannot serialize to TOML") });
            }
        },
    );

    return server;
}

const mcpHandler = createMcpHandler(() => buildServer(), {
    legacy: "stateless",
    onerror: () => console.error("MCP transport failed"),
});

function readBearerToken(request) {
    const authorization = request.headers.get("authorization");
    if (!authorization) return null;
    const [scheme, token] = authorization.trim().split(/\s+/, 2);
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;
    return token;
}

export default {
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/health" && request.method === "GET") {
            return Response.json({
                name: "toml-mcp",
                transport: "streamable-http",
                endpoint: "/",
                stateless: true,
            });
        }
        if (url.pathname !== "/") return new Response("Not found", { status: 404 });
        const token = readBearerToken(request);
        if (!token) {
            return Response.json(
                { error: "unauthorized", message: "Send a Pollinations API key as a bearer token." },
                { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="gen.pollinations.ai"' } },
            );
        }
        const body = await readMcpRequestBody(request, readRequestBody);
        if (body instanceof Response) return body;
        return mcpHandler.fetch(request, {
            ...body,
            authInfo: { token, clientId: "pollinations-api-key", scopes: [] },
        });
    },
};
