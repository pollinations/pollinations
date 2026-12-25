import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;
const MAX_TABLE_ROWS = 1000;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function linesOf(text) {
    return text.replace(/\r\n?/g, "\n").split("\n");
}

function isFence(line) {
    return /^\s*(```|~~~)/.test(line);
}

function headingsOf(lines) {
    const headings = [];
    let inFence = false;
    lines.forEach((line, index) => {
        if (isFence(line)) {
            inFence = !inFence;
            return;
        }
        if (inFence) return;
        const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
        if (match) {
            headings.push({
                level: match[1].length,
                title: match[2],
                line: index + 1,
            });
        }
    });
    return headings;
}

function slugify(title, seen) {
    const base =
        title
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s-]/gu, "")
            .trim()
            .replace(/\s+/g, "-") || "section";
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count ? `${base}-${count}` : base;
}

function splitTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((cell) => cell.trim());
}

function parseTable(lines) {
    for (let i = 1; i < lines.length; i++) {
        const separator = splitTableRow(lines[i]);
        if (
            separator.length < 2 ||
            !separator.every((cell) => /^:?-{1,}:?$/.test(cell))
        ) {
            continue;
        }
        const header = splitTableRow(lines[i - 1]);
        if (header.length !== separator.length) continue;
        const alignments = separator.map((cell) => {
            const left = cell.startsWith(":");
            const right = cell.endsWith(":");
            return left && right ? "center" : right ? "right" : left ? "left" : "none";
        });
        const rows = [];
        for (let j = i + 1; j < lines.length; j++) {
            if (!lines[j].includes("|") || !lines[j].trim()) break;
            rows.push(splitTableRow(lines[j]));
        }
        return { header, alignments, rows };
    }
    return null;
}

function formatTable(text) {
    const table = parseTable(linesOf(text));
    if (!table) throw new Error("No GFM table found (header row plus --- separator row required)");
    const { header, alignments, rows } = table;
    if (rows.length > MAX_TABLE_ROWS) {
        throw new Error(`Table has more than ${MAX_TABLE_ROWS} rows`);
    }
    const widths = header.map((cell, col) =>
        Math.max(
            3,
            cell.length,
            ...rows.map((row) => (row[col] ?? "").length),
        ),
    );
    const pad = (cell, col) => {
        const width = widths[col];
        const value = cell ?? "";
        switch (alignments[col]) {
            case "right":
                return value.padStart(width);
            case "center": {
                const total = width - value.length;
                const leftPad = Math.floor(total / 2);
                return " ".repeat(leftPad) + value + " ".repeat(total - leftPad);
            }
            default:
                return value.padEnd(width);
        }
    };
    const separatorCell = (col) => {
        const width = widths[col];
        switch (alignments[col]) {
            case "left":
                return ":" + "-".repeat(width - 1);
            case "right":
                return "-".repeat(width - 1) + ":";
            case "center":
                return ":" + "-".repeat(Math.max(1, width - 2)) + ":";
            default:
                return "-".repeat(width);
        }
    };
    const render = (cells) =>
        `| ${cells.map((cell, col) => pad(cell, col)).join(" | ")} |`;
    return [
        render(header),
        `| ${alignments.map((_, col) => separatorCell(col)).join(" | ")} |`,
        ...rows.map(render),
    ].join("\n");
}

function buildServer() {
    const server = new McpServer(
        { name: "markdown-mcp", title: "Markdown Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "markdown_outline",
        {
            description:
                "Extract ATX headings (outside fenced code) with levels and line numbers, plus a GitHub-style linked table of contents.",
            inputSchema: z.object({ text: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ text }) => {
            const headings = headingsOf(linesOf(text));
            const seen = new Map();
            const toc = headings
                .map(
                    (h) =>
                        `${"  ".repeat(h.level - 1)}- [${h.title}](#${slugify(h.title, seen)})`,
                )
                .join("\n");
            return json({ headings, toc });
        },
    );

    server.registerTool(
        "markdown_links",
        {
            description:
                "Extract inline links, images and autolinks with line numbers, classifying each as external, internal (path) or fragment (#anchor).",
            inputSchema: z.object({ text: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ text }) => {
            const links = [];
            const lineStarts = [0];
            for (let i = 0; i < text.length; i++) {
                if (text[i] === "\n") lineStarts.push(i + 1);
            }
            const lineOf = (index) =>
                lineStarts.filter((start) => start <= index).length;
            const pattern =
                /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|<((?:https?:\/\/)[^\s>]+)>/g;
            for (const match of text.matchAll(pattern)) {
                const url = match[4] ?? match[3];
                links.push({
                    text: match[4] ? url : match[2],
                    url,
                    kind: match[4] ? "autolink" : match[1] ? "image" : "link",
                    target: url.startsWith("#")
                        ? "fragment"
                        : /^[a-z][a-z0-9+.-]*:/i.test(url)
                          ? "external"
                          : "internal",
                    line: lineOf(match.index),
                });
            }
            return json({ links });
        },
    );

    server.registerTool(
        "markdown_shift_headings",
        {
            description:
                "Shift ATX heading levels by delta (-5..5), clamped to 1-6. Fenced code blocks are left unchanged.",
            inputSchema: z.object({
                text: z.string().max(MAX_INPUT_CHARS),
                delta: z.number().int().min(-5).max(5),
            }),
        },
        async ({ text, delta }) => {
            let inFence = false;
            const shifted = linesOf(text).map((line) => {
                if (isFence(line)) {
                    inFence = !inFence;
                    return line;
                }
                if (inFence) return line;
                return line.replace(/^(#{1,6})(\s+.*)$/, (_m, hashes, rest) => {
                    const level = Math.min(
                        6,
                        Math.max(1, hashes.length + delta),
                    );
                    return "#".repeat(level) + rest;
                });
            });
            return json({ text: shifted.join("\n") });
        },
    );

    server.registerTool(
        "markdown_table_format",
        {
            description:
                "Reformat a GitHub-flavored Markdown table (header, separator row, body rows) into aligned columns.",
            inputSchema: z.object({ text: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ text }) => {
            try {
                return json({ text: formatTable(text) });
            } catch (error) {
                return json({
                    error: error instanceof Error ? error.message : "Invalid table",
                });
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
                name: "markdown-mcp",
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
