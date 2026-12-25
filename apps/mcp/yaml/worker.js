import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function parseYamlDocument(text) {
    try {
        return { ok: true, value: parse(text, { merge: true }) };
    } catch (error) {
        const linePos = error?.linePos?.[0];
        return {
            ok: false,
            error: error instanceof Error ? error.message : "Invalid YAML document",
            ...(linePos
                ? { line: linePos.line, column: linePos.col }
                : {}),
        };
    }
}

function yamlType(value) {
    if (value === null || value === undefined) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

function buildServer() {
    const server = new McpServer(
        { name: "yaml-mcp", title: "YAML Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "yaml_validate",
        {
            description:
                "Validate a YAML document and report its top-level type, or the parse error with line and column.",
            inputSchema: z.object({ yaml: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ yaml }) => {
            const parsed = parseYamlDocument(yaml);
            if (!parsed.ok) {
                return json({
                    valid: false,
                    error: parsed.error,
                    line: parsed.line ?? null,
                    column: parsed.column ?? null,
                });
            }
            return json({ valid: true, type: yamlType(parsed.value) });
        },
    );

    server.registerTool(
        "yaml_to_json",
        {
            description:
                "Parse a YAML document (anchors and aliases resolved) into its JSON value.",
            inputSchema: z.object({ yaml: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ yaml }) => {
            const parsed = parseYamlDocument(yaml);
            if (!parsed.ok) return json({ error: parsed.error });
            return json({ json: parsed.value ?? null });
        },
    );

    server.registerTool(
        "json_to_yaml",
        {
            description:
                "Serialize a JSON document as YAML.",
            inputSchema: z.object({ json: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ json: text }) => {
            let value;
            try {
                value = JSON.parse(text);
            } catch (error) {
                return json({
                    error: error instanceof Error ? error.message : "Invalid JSON",
                });
            }
            return json({ yaml: stringify(value) });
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
                name: "yaml-mcp",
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
