import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_PATTERN_CHARS = 500;
const MAX_TEXT_CHARS = 256 * 1024;
const MAX_MATCHES = 1000;
const ALLOWED_FLAGS = new Set(["d", "g", "i", "m", "s", "u", "y"]);

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function normalizeFlags(flags) {
    const value = flags ?? "";
    const seen = new Set();
    for (const flag of value) {
        if (!ALLOWED_FLAGS.has(flag)) return { error: `Unsupported flag: ${flag}` };
        if (seen.has(flag)) return { error: `Duplicate flag: ${flag}` };
        seen.add(flag);
    }
    return { flags: value };
}

function compile(pattern, flags, { global = false } = {}) {
    const normalized = normalizeFlags(flags);
    if (normalized.error) return normalized;
    let flagString = normalized.flags;
    if (global && !flagString.includes("g")) flagString += "g";
    try {
        return { regex: new RegExp(pattern, flagString), flags: flagString };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Invalid regular expression",
        };
    }
}

function groupsOf(match) {
    if (!match.groups) return null;
    const groups = {};
    for (const [name, value] of Object.entries(match.groups)) {
        groups[name] = value ?? null;
    }
    return groups;
}

function describeMatch(match) {
    return {
        value: match[0],
        index: match.index,
        groups: groupsOf(match),
        captures: match.slice(1).map((value) => value ?? null),
    };
}

function buildServer() {
    const server = new McpServer(
        { name: "regex-mcp", title: "Regex Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "regex_test",
        {
            description:
                "Test whether a regular expression matches text. Returns the first match (value, index, captures and named groups) or matched:false. Flags are a subset of d,g,i,m,s,u,y with no duplicates.",
            inputSchema: z.object({
                pattern: z.string().min(1).max(MAX_PATTERN_CHARS),
                text: z.string().max(MAX_TEXT_CHARS),
                flags: z.string().max(16).optional(),
            }),
        },
        async ({ pattern, text, flags }) => {
            const compiled = compile(pattern, flags);
            if (compiled.error) return json({ error: compiled.error });
            const match = compiled.regex.exec(text);
            if (!match) return json({ matched: false, flags: compiled.flags });
            return json({
                matched: true,
                flags: compiled.flags,
                match: describeMatch(match),
            });
        },
    );

    server.registerTool(
        "regex_match_all",
        {
            description:
                "Find all non-overlapping matches of a regular expression in text (search is made global). Each match reports value, index, captures and named groups; results are capped and report truncation.",
            inputSchema: z.object({
                pattern: z.string().min(1).max(MAX_PATTERN_CHARS),
                text: z.string().max(MAX_TEXT_CHARS),
                flags: z.string().max(16).optional(),
            }),
        },
        async ({ pattern, text, flags }) => {
            const compiled = compile(pattern, flags, { global: true });
            if (compiled.error) return json({ error: compiled.error });
            const matches = [];
            let truncated = false;
            for (const match of text.matchAll(compiled.regex)) {
                if (matches.length >= MAX_MATCHES) {
                    truncated = true;
                    break;
                }
                matches.push(describeMatch(match));
            }
            return json({
                flags: compiled.flags,
                matches,
                count: matches.length,
                truncated,
            });
        },
    );

    server.registerTool(
        "regex_replace",
        {
            description:
                "Replace matches of a regular expression in text. Replacement may use $1-$9, $&, $` and $' substitution patterns as in String.replace; with the g flag all matches are replaced, otherwise only the first. Returns the result and replacement count.",
            inputSchema: z.object({
                pattern: z.string().min(1).max(MAX_PATTERN_CHARS),
                text: z.string().max(MAX_TEXT_CHARS),
                replacement: z.string().max(MAX_TEXT_CHARS),
                flags: z.string().max(16).optional(),
            }),
        },
        async ({ pattern, text, replacement, flags }) => {
            const compiled = compile(pattern, flags);
            if (compiled.error) return json({ error: compiled.error });
            let replacements = 0;
            if (compiled.flags.includes("g")) {
                replacements = [...text.matchAll(compiled.regex)].length;
            } else if (compiled.regex.test(text)) {
                replacements = 1;
            }
            const result = text.replace(
                new RegExp(pattern, compiled.flags),
                replacement,
            );
            return json({ result, replacements });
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
                name: "regex-mcp",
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
