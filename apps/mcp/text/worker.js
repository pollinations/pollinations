import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";

const MAX_DIFF_CHARS = 256 * 1024;
const MAX_REGEX_CHARS = 64 * 1024;
const MAX_MATCHES = 20;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

/** Unified-style line diff using an LCS table bounded by max chars. */
function lineDiff(before, after) {
    const a = before.length ? before.replace(/\r\n?/g, "\n").split("\n") : [];
    const b = after.length ? after.replace(/\r\n?/g, "\n").split("\n") : [];
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix])
        prefix++;
    let suffix = 0;
    while (
        suffix < a.length - prefix &&
        suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    )
        suffix++;
    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] =
                midA[i] === midB[j]
                    ? dp[i + 1][j + 1] + 1
                    : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const lines = [];
    for (let i = 0; i < prefix; i++) lines.push(` ${a[i]}`);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (midA[i] === midB[j]) {
            lines.push(` ${midA[i]}`);
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            lines.push(`-${midA[i++]}`);
        } else {
            lines.push(`+${midB[j++]}`);
        }
    }
    while (i < n) lines.push(`-${midA[i++]}`);
    while (j < m) lines.push(`+${midB[j++]}`);
    for (let k = 0; k < suffix; k++) lines.push(` ${a[a.length - suffix + k]}`);
    return lines.join("\n");
}

function words(text) {
    return (text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []);
}

function splitCase(text) {
    return text
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
}

function convertCase(text, style) {
    const parts = splitCase(text);
    const lower = parts.map((p) => p.toLocaleLowerCase());
    const title = parts.map((p) => p[0].toLocaleUpperCase() + p.slice(1).toLocaleLowerCase());
    switch (style) {
        case "snake_case":
            return lower.join("_");
        case "kebab-case":
            return lower.join("-");
        case "camelCase":
            return title[0] ? title[0][0].toLocaleLowerCase() + title[0].slice(1) + title.slice(1).join("") : "";
        case "PascalCase":
            return title.join("");
        case "UPPER_CASE":
            return lower.join("_").toLocaleUpperCase();
        case "Title Case":
            return title.join(" ");
    }
}

function buildServer() {
    const server = new McpServer(
        { name: "text-mcp", title: "Text Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "diff_text",
        {
            description:
                "Return a line-by-line diff between two texts (' ' unchanged, '-' removed, '+' added). Inputs are capped at 256 KiB each.",
            inputSchema: z.object({
                before: z.string().max(MAX_DIFF_CHARS),
                after: z.string().max(MAX_DIFF_CHARS),
            }),
        },
        async ({ before, after }) => json({ diff: lineDiff(before, after) }),
    );

    server.registerTool(
        "text_stats",
        {
            description:
                "Count lines, words, characters, UTF-8 bytes, sentences, and estimated reading time in a text.",
            inputSchema: z.object({ text: z.string().max(MAX_DIFF_CHARS) }),
        },
        async ({ text }) => {
            const list = words(text);
            const sentences = (text.match(/[.!?]+(?:\s|$)/g) ?? []).length;
            const lines = text.length ? text.replace(/\r\n?/g, "\n").split("\n").length : 0;
            return json({
                lines,
                words: list.length,
                characters: [...text].length,
                bytes: new TextEncoder().encode(text).length,
                sentences,
                readingSeconds: Math.round((list.length / 200) * 60),
            });
        },
    );

    server.registerTool(
        "case_convert",
        {
            description:
                "Convert text between snake_case, kebab-case, camelCase, PascalCase, UPPER_CASE and Title Case.",
            inputSchema: z.object({
                text: z.string().max(MAX_DIFF_CHARS),
                style: z.enum([
                    "snake_case",
                    "kebab-case",
                    "camelCase",
                    "PascalCase",
                    "UPPER_CASE",
                    "Title Case",
                ]),
            }),
        },
        async ({ text, style }) => json({ text: convertCase(text, style) }),
    );

    server.registerTool(
        "regex_match",
        {
            description:
                "Match a regular expression against text and return up to 20 matches with capture groups and offsets. Inputs capped at 64 KiB.",
            inputSchema: z.object({
                pattern: z.string().min(1).max(512),
                text: z.string().max(MAX_REGEX_CHARS),
                flags: z.string().max(8).optional(),
            }),
        },
        async ({ pattern, text, flags }) => {
            let re;
            try {
                re = new RegExp(pattern, flags ?? "g");
            } catch (error) {
                return json({ error: error instanceof Error ? error.message : "Invalid pattern" });
            }
            if (!re.global) re = new RegExp(re.source, `${re.flags}g`);
            const matches = [];
            for (const m of text.matchAll(re)) {
                matches.push({
                    match: m[0],
                    index: m.index ?? 0,
                    groups: m.groups ?? null,
                    captures: m.slice(1),
                });
                if (matches.length >= MAX_MATCHES) break;
            }
            return json({ count: matches.length, matches });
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
                name: "text-mcp",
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
