import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;
const MAX_CSV_ROWS = 1000;
const MAX_QUERY_MATCHES = 100;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function errorJson(message) {
    return json({ error: message });
}

function parseJson(text) {
    try {
        return { ok: true, value: JSON.parse(text) };
    } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid JSON";
        const position = /position\s+(\d+)/.exec(message)?.[1];
        return {
            ok: false,
            error: message,
            ...(position ? { position: Number(position) } : {}),
        };
    }
}

function jsonType(value) {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

function queryPath(root, path) {
    const trimmed = path.trim();
    if (trimmed === "" || trimmed === "$") return [root];
    const tokens = [
        ...trimmed.replace(/^\$\.?/, "").matchAll(/([^.[\]]+)|\[(\d+|\*)\]/g),
    ].map((match) => match[2] ?? match[1]);
    let current = [root];
    for (const token of tokens) {
        const next = [];
        for (const value of current) {
            if (token === "*") {
                if (Array.isArray(value)) next.push(...value);
                else if (value && typeof value === "object") next.push(...Object.values(value));
            } else if (Array.isArray(value)) {
                const index = Number(token);
                if (Number.isInteger(index) && index in value) next.push(value[index]);
            } else if (value && typeof value === "object" && token in value) {
                next.push(value[token]);
            }
            if (next.length > MAX_QUERY_MATCHES) break;
        }
        current = next;
        if (!current.length) break;
    }
    return current.slice(0, MAX_QUERY_MATCHES);
}

function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    const pushField = () => {
        row.push(field);
        field = "";
    };
    const pushRow = () => {
        pushField();
        rows.push(row);
        row = [];
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    quoted = false;
                }
            } else {
                field += ch;
            }
        } else if (ch === '"') {
            quoted = true;
        } else if (ch === ",") {
            pushField();
        } else if (ch === "\n") {
            pushRow();
        } else if (ch !== "\r") {
            field += ch;
        }
    }
    if (quoted) throw new Error("Unterminated quoted CSV field");
    if (field.length || row.length) pushRow();
    return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

function csvCell(value) {
    if (value === null || value === undefined) return "";
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function buildServer() {
    const server = new McpServer(
        { name: "data-mcp", title: "Data Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "json_validate",
        {
            description:
                "Validate a JSON document and report its top-level type, or the parse error and its position.",
            inputSchema: z.object({ text: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ text }) => {
            const parsed = parseJson(text);
            if (!parsed.ok) {
                return json({ valid: false, error: parsed.error, position: parsed.position ?? null });
            }
            return json({ valid: true, type: jsonType(parsed.value) });
        },
    );

    server.registerTool(
        "json_format",
        {
            description:
                "Pretty-print JSON with an indent of 2, 4 or a tab, or minify it.",
            inputSchema: z.object({
                text: z.string().max(MAX_INPUT_CHARS),
                indent: z.union([z.literal(2), z.literal(4), z.literal("tab")]).optional(),
                minify: z.boolean().optional(),
            }),
        },
        async ({ text, indent, minify }) => {
            const parsed = parseJson(text);
            if (!parsed.ok) return errorJson(parsed.error);
            const formatted = minify
                ? JSON.stringify(parsed.value)
                : JSON.stringify(parsed.value, null, indent === "tab" ? "\t" : (indent ?? 2));
            return json({ text: formatted });
        },
    );

    server.registerTool(
        "json_query",
        {
            description:
                "Extract values with a simple path like users[0].name, $.items[*].id or a.b.c. At most 100 matches are returned.",
            inputSchema: z.object({
                json: z.string().max(MAX_INPUT_CHARS),
                path: z.string().min(1).max(512),
            }),
        },
        async ({ json: text, path }) => {
            const parsed = parseJson(text);
            if (!parsed.ok) return errorJson(parsed.error);
            return json({ matches: queryPath(parsed.value, path) });
        },
    );

    server.registerTool(
        "csv_to_json",
        {
            description:
                "Parse RFC 4180 CSV (quoted fields, escaped quotes, embedded newlines) into row objects, or arrays when header is false.",
            inputSchema: z.object({
                csv: z.string().max(MAX_INPUT_CHARS),
                header: z.boolean().optional(),
            }),
        },
        async ({ csv, header }) => {
            let rows;
            try {
                rows = parseCsv(csv).slice(0, MAX_CSV_ROWS + 1);
            } catch (error) {
                return errorJson(error instanceof Error ? error.message : "Invalid CSV");
            }
            const truncated = rows.length > MAX_CSV_ROWS;
            rows = rows.slice(0, MAX_CSV_ROWS + (header === false ? 0 : 1));
            if (header === false) return json({ rows, truncated });
            const [head, ...body] = rows;
            return json({
                rows: body.map((row) =>
                    Object.fromEntries((head ?? []).map((key, i) => [key, row[i] ?? ""])),
                ),
                truncated,
            });
        },
    );

    server.registerTool(
        "json_to_csv",
        {
            description:
                "Convert a JSON array of flat objects to CSV. Columns are the union of object keys in first-seen order.",
            inputSchema: z.object({ json: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ json: text }) => {
            const parsed = parseJson(text);
            if (!parsed.ok) return errorJson(parsed.error);
            if (!Array.isArray(parsed.value)) return errorJson("JSON must be an array");
            const columns = [];
            for (const item of parsed.value) {
                if (!item || typeof item !== "object" || Array.isArray(item)) {
                    return errorJson("JSON array entries must be objects");
                }
                for (const key of Object.keys(item)) {
                    if (!columns.includes(key)) columns.push(key);
                }
            }
            const lines = [columns.map(csvCell).join(",")];
            for (const item of parsed.value) {
                lines.push(columns.map((c) => csvCell(item[c])).join(","));
            }
            return json({ csv: lines.join("\n"), columns });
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
                name: "data-mcp",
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
