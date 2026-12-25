import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 256 * 1024;
const MAX_ADDRESSES = 200;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function unfoldHeaders(text) {
    const lines = text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .reduce((acc, line) => {
            if (/^[ \t]/.test(line) && acc.length) {
                acc[acc.length - 1] += ` ${line.trim()}`;
            } else {
                acc.push(line);
            }
            return acc;
        }, []);
    return lines;
}

function splitAddresses(value) {
    const out = [];
    let current = "";
    let quoted = false;
    for (const ch of value) {
        if (ch === '"') quoted = !quoted;
        if (ch === "," && !quoted) {
            out.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    if (current.trim()) out.push(current.trim());
    return out;
}

function parseEmail(raw) {
    const lines = unfoldHeaders(raw);
    const blank = lines.findIndex((line) => line === "");
    const headerLines = blank < 0 ? lines : lines.slice(0, blank);
    const body = blank < 0 ? "" : lines.slice(blank + 1).join("\n");
    const headers = {};
    for (const line of headerLines) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (!name) continue;
        if (name in headers) {
            headers[name] = Array.isArray(headers[name])
                ? [...headers[name], value]
                : [headers[name], value];
        } else {
            headers[name] = value;
        }
    }
    const first = (name) =>
        Array.isArray(headers[name]) ? headers[name][0] : headers[name];
    return {
        headers,
        subject: first("subject") ?? null,
        from: first("from") ?? null,
        to: splitAddresses(first("to") ?? ""),
        cc: splitAddresses(first("cc") ?? ""),
        date: first("date") ?? null,
        messageId: first("message-id") ?? null,
        body,
    };
}

function validateEmail(address) {
    const value = address.trim();
    const fail = (reason) => ({ valid: false, reason });
    if (!value) return fail("empty address");
    if (/\s/.test(value)) return fail("contains whitespace");
    const parts = value.split("@");
    if (parts.length < 2) return fail("missing @");
    if (parts.length > 2) return fail("multiple @ signs");
    const [local, domain] = parts;
    if (!local) return fail("empty local part");
    if (local.length > 64) return fail("local part longer than 64 characters");
    if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) {
        return fail("invalid character in local part");
    }
    if (local.startsWith(".") || local.endsWith(".")) {
        return fail("local part starts or ends with a dot");
    }
    if (local.includes("..")) return fail("consecutive dots in local part");
    if (!domain) return fail("empty domain");
    if (domain.length > 255) return fail("domain longer than 255 characters");
    const labels = domain.split(".");
    if (labels.length < 2) return fail("domain needs at least two labels");
    for (const label of labels) {
        if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) {
            return fail("invalid domain label");
        }
    }
    const tld = labels[labels.length - 1];
    if (!/^[A-Za-z]{2,}$/.test(tld)) return fail("top-level domain needs at least two letters");
    return { valid: true };
}

function buildServer() {
    const server = new McpServer(
        { name: "email-mcp", title: "Email Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "email_parse",
        {
            description:
                "Parse a raw email (RFC 5322 headers + body): unfolded headers map, subject/from/to/cc/date/messageId fields, and body.",
            inputSchema: z.object({ raw: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ raw }) => json(parseEmail(raw)),
    );

    server.registerTool(
        "email_extract_addresses",
        {
            description:
                "Extract email addresses from free text, deduplicated case-insensitively in first-seen order.",
            inputSchema: z.object({ text: z.string().max(MAX_INPUT_CHARS) }),
        },
        async ({ text }) => {
            const seen = new Set();
            const addresses = [];
            for (const match of text.matchAll(EMAIL_RE)) {
                const key = match[0].toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                addresses.push(match[0]);
                if (addresses.length >= MAX_ADDRESSES) break;
            }
            return json({ addresses, truncated: addresses.length >= MAX_ADDRESSES });
        },
    );

    server.registerTool(
        "email_validate",
        {
            description:
                "Validate email address syntax (local part rules, domain labels, and a 2+ letter TLD) with a specific failure reason.",
            inputSchema: z.object({ address: z.string().min(1).max(1024) }),
        },
        async ({ address }) => json(validateEmail(address)),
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
                name: "email-mcp",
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
