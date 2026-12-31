import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { format } from "sql-formatter";
import { z } from "zod";
import { createMCPResponse, createTextContent } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MAX_INPUT_CHARS = 512 * 1024;
const DIALECT_RE = /^[a-z0-9]{1,32}$/i;

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function normalizeDialect(dialect) {
    const value = (dialect ?? "sql").trim().toLowerCase();
    if (!DIALECT_RE.test(value)) return null;
    return value;
}

function usesBackslashEscapes(dialect) {
    return (
        dialect === "mysql" ||
        dialect === "mariadb" ||
        dialect === "bigquery" ||
        dialect === "singlestoredb"
    );
}

function supportsDollarQuotes(dialect) {
    return dialect === "postgresql" || dialect === "redshift";
}

/**
 * Tokenize SQL while respecting strings, quoted identifiers and comments.
 * Tokens carry exact slices so callers can rebuild text without altering code.
 */
function scanSql(sql, dialect) {
    const tokens = [];
    const backslash = usesBackslashEscapes(dialect);
    const dollar = supportsDollarQuotes(dialect);
    let i = 0;
    const push = (type, start, end) => {
        tokens.push({ type, value: sql.slice(start, end), start, end });
    };

    while (i < sql.length) {
        const ch = sql[i];
        const next = sql[i + 1];

        if (/\s/.test(ch)) {
            const start = i;
            while (i < sql.length && /\s/.test(sql[i])) i += 1;
            push("whitespace", start, i);
            continue;
        }

        if (ch === "-" && next === "-") {
            const start = i;
            i += 2;
            while (i < sql.length && sql[i] !== "\n") i += 1;
            push("line_comment", start, i);
            continue;
        }

        if (ch === "#" && (dialect === "mysql" || dialect === "mariadb")) {
            const start = i;
            i += 1;
            while (i < sql.length && sql[i] !== "\n") i += 1;
            push("line_comment", start, i);
            continue;
        }

        if (ch === "/" && next === "*") {
            const start = i;
            i += 2;
            while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
                i += 1;
            }
            i = Math.min(sql.length, i + 2);
            push("block_comment", start, i);
            continue;
        }

        if (ch === "'" || ch === '"' || ch === "`") {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < sql.length) {
                if (backslash && sql[i] === "\\") {
                    i += 2;
                    continue;
                }
                if (sql[i] === quote) {
                    if (sql[i + 1] === quote) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            push(quote === "'" ? "string" : "quoted", start, Math.min(i, sql.length));
            continue;
        }

        if (
            ch === "[" &&
            (dialect === "transactsql" || dialect === "sqlite")
        ) {
            const start = i;
            i += 1;
            while (i < sql.length) {
                if (sql[i] === "]") {
                    if (sql[i + 1] === "]") {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            push("quoted", start, Math.min(i, sql.length));
            continue;
        }

        if (ch === "$" && dollar) {
            const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
            if (tag) {
                const delimiter = tag[0];
                const close = sql.indexOf(delimiter, i + delimiter.length);
                const end = close < 0 ? sql.length : close + delimiter.length;
                push("string", i, end);
                i = end;
                continue;
            }
        }

        if (ch === ";") {
            push("semicolon", i, i + 1);
            i += 1;
            continue;
        }

        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
            push("word", start, i);
            continue;
        }

        push("other", i, i + 1);
        i += 1;
    }
    return tokens;
}

function isCodeToken(token) {
    return !(
        token.type === "whitespace" ||
        token.type === "line_comment" ||
        token.type === "block_comment" ||
        token.type === "semicolon"
    );
}

function splitStatements(sql, dialect) {
    const statements = [];
    let buffer = [];
    let hasCode = false;
    for (const token of scanSql(sql, dialect)) {
        if (token.type === "semicolon") {
            if (hasCode) {
                const statement = buffer.join("").trim();
                if (statement) statements.push(statement);
            }
            buffer = [];
            hasCode = false;
            continue;
        }
        buffer.push(token.value);
        if (isCodeToken(token)) hasCode = true;
    }
    if (hasCode) {
        const statement = buffer.join("").trim();
        if (statement) statements.push(statement);
    }
    return statements;
}

function stripComments(sql, dialect) {
    const parts = [];
    for (const token of scanSql(sql, dialect)) {
        if (token.type === "block_comment") {
            parts.push(" ");
        } else if (token.type === "line_comment") {
            // Keep the following newline (a separate whitespace token).
        } else {
            parts.push(token.value);
        }
    }
    return parts.join("").trim();
}

function buildServer() {
    const server = new McpServer(
        { name: "sql-mcp", title: "SQL Tools MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "sql_format",
        {
            description:
                "Format SQL with sql-formatter for a chosen dialect (sql, postgresql, mysql, mariadb, sqlite, transactsql, plsql, bigquery, snowflake, redshift, spark, hive, trino, db2, n1ql). Options: keywordCase upper/lower/preserve, indent width, lines between queries.",
            inputSchema: z.object({
                sql: z.string().min(1).max(MAX_INPUT_CHARS),
                dialect: z.string().max(32).optional(),
                keywordCase: z.enum(["upper", "lower", "preserve"]).optional(),
                indent: z.number().int().min(1).max(8).optional(),
                linesBetweenQueries: z.number().int().min(0).max(5).optional(),
            }),
        },
        async ({ sql, dialect, keywordCase, indent, linesBetweenQueries }) => {
            const language = normalizeDialect(dialect);
            if (!language) return json({ error: `Invalid dialect: ${dialect}` });
            try {
                return json({
                    sql: format(sql, {
                        language,
                        keywordCase: keywordCase ?? "upper",
                        tabWidth: indent ?? 2,
                        useTabs: false,
                        linesBetweenQueries: linesBetweenQueries ?? 1,
                    }),
                    dialect: language,
                });
            } catch (error) {
                return json({
                    error: error instanceof Error ? error.message : "Invalid SQL",
                });
            }
        },
    );

    server.registerTool(
        "sql_split",
        {
            description:
                "Split a SQL script into individual statements on top-level semicolons, ignoring semicolons inside strings, quoted identifiers, dollar-quoted bodies and comments. Comment-only trailing segments are dropped.",
            inputSchema: z.object({
                sql: z.string().min(1).max(MAX_INPUT_CHARS),
                dialect: z.string().max(32).optional(),
            }),
        },
        async ({ sql, dialect }) => {
            const language = normalizeDialect(dialect);
            if (!language) return json({ error: `Invalid dialect: ${dialect}` });
            const statements = splitStatements(sql, language);
            return json({ statements, count: statements.length });
        },
    );

    server.registerTool(
        "sql_strip_comments",
        {
            description:
                "Remove SQL comments (-- line comments, /* block comments */, and # comments for mysql/mariadb) while leaving strings, quoted identifiers and code intact. Block comments become a single space.",
            inputSchema: z.object({
                sql: z.string().min(1).max(MAX_INPUT_CHARS),
                dialect: z.string().max(32).optional(),
            }),
        },
        async ({ sql, dialect }) => {
            const language = normalizeDialect(dialect);
            if (!language) return json({ error: `Invalid dialect: ${dialect}` });
            return json({ sql: stripComments(sql, language) });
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
                name: "sql-mcp",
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
