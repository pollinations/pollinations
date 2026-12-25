import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;
const MAX_LINKS = 200;

const NAMED_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    copy: "©",
    reg: "®",
    trade: "™",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    laquo: "«",
    raquo: "»",
    bull: "•",
    middot: "·",
    deg: "°",
    plusmn: "±",
    times: "×",
    divide: "÷",
    euro: "€",
    pound: "£",
    yen: "¥",
    cent: "¢",
};

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function decodeEntities(text) {
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, entity) => {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
                ? String.fromCodePoint(code)
                : whole;
        }
        if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
                ? String.fromCodePoint(code)
                : whole;
        }
        return NAMED_ENTITIES[entity] ?? whole;
    });
}

function stripTags(html) {
    return html.replace(/<[^>]*>/g, "");
}

function htmlToText(html) {
    const withoutBlocks = html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
        .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|ul|ol|table|blockquote|pre)>/gi, "\n")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/?(p|div|li|tr|td|th|h[1-6]|section|article|header|footer|ul|ol|table|blockquote|pre|span|a|b|i|em|strong|code)[^>]*>/gi, " ");
    return decodeEntities(stripTags(withoutBlocks))
        .split("\n")
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .filter((line, index, lines) => line !== "" || (index > 0 && lines[index - 1] !== ""))
        .join("\n")
        .trim();
}

function targetOf(url) {
    if (url.startsWith("#")) return "fragment";
    return /^[a-z][a-z0-9+.-]*:/i.test(url) ? "external" : "internal";
}

function buildServer() {
    const server = new McpServer(
        { name: "html-mcp", title: "HTML Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "html_to_text",
        {
            description:
                "Convert HTML to readable plain text: scripts, styles and comments removed, block elements become newlines, entities decoded.",
            inputSchema: z.object({ html: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ html }) => json({ text: htmlToText(html) }),
    );

    server.registerTool(
        "html_extract_links",
        {
            description:
                "Extract <a href> links and <img src> images with their text/alt, classified as external, internal or fragment.",
            inputSchema: z.object({ html: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ html }) => {
            const found = [];
            for (const match of html.matchAll(
                /<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a\s*>/gi,
            )) {
                const url = decodeEntities(match[2].trim());
                found.push({
                    index: match.index,
                    text: decodeEntities(stripTags(match[3]).replace(/\s+/g, " ")).trim(),
                    url,
                    kind: "link",
                    target: targetOf(url),
                });
            }
            for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
                const src = /src\s*=\s*(["'])(.*?)\1/i.exec(match[0]);
                if (!src) continue;
                const alt = /alt\s*=\s*(["'])(.*?)\1/i.exec(match[0]);
                const url = decodeEntities(src[2].trim());
                found.push({
                    index: match.index,
                    text: decodeEntities(alt?.[2] ?? ""),
                    url,
                    kind: "image",
                    target: targetOf(url),
                });
            }
            found.sort((a, b) => a.index - b.index);
            const links = found
                .slice(0, MAX_LINKS)
                .map(({ index: _index, ...link }) => link);
            return json({ links, truncated: found.length > MAX_LINKS });
        },
    );

    server.registerTool(
        "html_headings",
        {
            description:
                "Extract h1-h6 headings from HTML with their levels and plain text.",
            inputSchema: z.object({ html: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ html }) => {
            const headings = [];
            const pattern = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi;
            for (const match of html.matchAll(pattern)) {
                headings.push({
                    level: Number(match[1]),
                    text: decodeEntities(stripTags(match[2]).replace(/\s+/g, " ")).trim(),
                });
            }
            return json({ headings });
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
                name: "html-mcp",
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
