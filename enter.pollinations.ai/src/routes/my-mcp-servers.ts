import { requireAccountPermission } from "@shared/auth/account-permissions.ts";
import { myMcpServer } from "@shared/db/my-mcp-servers.ts";
import { readMcpResult } from "@shared/mcp-result.ts";
import { validator } from "@shared/middleware/validator.ts";
import {
    fetchMyMcp,
    MY_MCP_SERVER_LIMIT,
    MyMcpNameSchema,
    MyMcpServerInputSchema,
    validateMyMcpUrl,
} from "@shared/my-mcp.ts";
import { encryptSecret } from "@shared/secret-encryption.ts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import {
    accountRateLimit,
    auth,
    sessionTokenRateLimit,
} from "../middleware/auth.ts";
import { limitAccountAction } from "../services/action-cooldown.ts";
import { getCurrentGenOrigin } from "./well-known.ts";

const MyMcpServerSchema = z.object({
    name: z.string(),
    url: z.string(),
    headerName: z.string().nullable(),
    // Where the owner's keys and agents reach it.
    mcpUrl: z.string(),
});

type MyMcpTool = { name: string; description?: string };

/** Check a server the way an MCP client starts: initialize, then list tools. */
async function listMyMcpTools(
    url: string,
    savedHeaders: Headers,
): Promise<MyMcpTool[]> {
    const send = async (
        message: Record<string, unknown>,
        extra: Record<string, string> = {},
    ) => {
        const headers = new Headers(savedHeaders);
        headers.set("content-type", "application/json");
        headers.set("accept", "application/json, text/event-stream");
        for (const [name, value] of Object.entries(extra)) {
            headers.set(name, value);
        }
        const response = await fetchMyMcp(
            url,
            headers,
            JSON.stringify({ jsonrpc: "2.0", ...message }),
        );
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(
                `MCP server answered ${String(message.method)} with HTTP ${response.status}`,
            );
        }
        return response;
    };
    const initialized = await send({
        id: 1,
        method: "initialize",
        params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "pollinations", version: "1.0.0" },
        },
    });
    const sessionId = initialized.headers.get("mcp-session-id");
    const { protocolVersion } = await readMcpResult(initialized, 1);
    const session: Record<string, string> = {
        "mcp-protocol-version": String(protocolVersion),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
    await (
        await send({ method: "notifications/initialized" }, session)
    ).body?.cancel();
    const { tools } = await readMcpResult(
        await send({ id: 2, method: "tools/list" }, session),
        2,
    );
    if (!Array.isArray(tools)) {
        throw new Error("MCP server returned no tool list");
    }
    return tools.map(({ name, description }) => ({
        name: String(name),
        ...(typeof description === "string" ? { description } : {}),
    }));
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export const myMcpServersRoutes = new Hono<Env>()
    .use(sessionTokenRateLimit)
    .use(auth({ allowSessionCookie: false, allowApiKey: true }))
    .use(accountRateLimit)
    .use("*", async (c, next) => {
        c.var.auth.requireUser();
        requireAccountPermission(c, "keys");
        await next();
    })
    .get(
        "/",
        describeRoute({
            tags: ["👤 Account"],
            summary: "List My MCP Servers",
            responses: {
                200: {
                    description:
                        "Saved MCP servers; header values are never returned",
                    content: {
                        "application/json": {
                            schema: resolver(
                                z.object({ data: z.array(MyMcpServerSchema) }),
                            ),
                        },
                    },
                },
            },
        }),
        async (c) => {
            const user = c.var.auth.requireUser();
            const rows = await drizzle(c.env.DB)
                .select({
                    name: myMcpServer.name,
                    url: myMcpServer.url,
                    headerName: myMcpServer.headerName,
                })
                .from(myMcpServer)
                .where(eq(myMcpServer.userId, user.id))
                .orderBy(myMcpServer.name);
            const origin = getCurrentGenOrigin(c);
            return c.json({
                data: rows.map((row) => ({
                    ...row,
                    mcpUrl: `${origin}/mcp/my/${row.name}`,
                })),
            });
        },
    )
    .post(
        "/",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Save My MCP Server",
            description:
                "Saves the server after it answers tools/list, replacing a saved server with the same name.",
            responses: {
                200: { description: "Saved server and its tools" },
                400: {
                    description:
                        "The URL is not allowed or the server did not answer",
                },
            },
        }),
        validator("json", MyMcpServerInputSchema),
        async (c) => {
            const user = c.var.auth.requireUser();
            const { name, url, header } = c.req.valid("json");
            const db = drizzle(c.env.DB);
            const saved = await db
                .select({ name: myMcpServer.name })
                .from(myMcpServer)
                .where(eq(myMcpServer.userId, user.id));
            if (
                saved.length >= MY_MCP_SERVER_LIMIT &&
                !saved.some((row) => row.name === name)
            ) {
                throw new HTTPException(400, {
                    message: `You can save up to ${MY_MCP_SERVER_LIMIT} MCP servers`,
                });
            }
            try {
                validateMyMcpUrl(url);
            } catch (error) {
                throw new HTTPException(400, { message: errorMessage(error) });
            }
            // Each save calls the server, so it counts against the account.
            await limitAccountAction(c, "my-mcp-save", user.id);
            let tools: Awaited<ReturnType<typeof listMyMcpTools>>;
            try {
                tools = await listMyMcpTools(
                    url,
                    new Headers(header ? [[header.name, header.value]] : []),
                );
            } catch (error) {
                throw new HTTPException(400, {
                    message: `Couldn't list the server's tools: ${errorMessage(error)}`,
                });
            }
            const row = {
                url,
                headerName: header?.name ?? null,
                headerValueCiphertext: header
                    ? await encryptSecret(
                          header.value,
                          c.env.BETTER_AUTH_SECRET,
                      )
                    : null,
            };
            await db
                .insert(myMcpServer)
                .values({
                    userId: user.id,
                    name,
                    createdAt: new Date(),
                    ...row,
                })
                .onConflictDoUpdate({
                    target: [myMcpServer.userId, myMcpServer.name],
                    set: row,
                });
            return c.json({
                name,
                url,
                headerName: row.headerName,
                mcpUrl: `${getCurrentGenOrigin(c)}/mcp/my/${name}`,
                tools,
            });
        },
    )
    .delete(
        "/:name",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Delete My MCP Server",
            responses: { 204: { description: "Server deleted" } },
        }),
        validator("param", z.object({ name: MyMcpNameSchema })),
        async (c) => {
            const user = c.var.auth.requireUser();
            await drizzle(c.env.DB)
                .delete(myMcpServer)
                .where(
                    and(
                        eq(myMcpServer.userId, user.id),
                        eq(myMcpServer.name, c.req.valid("param").name),
                    ),
                );
            return c.body(null, 204);
        },
    );
