import { requireAccountPermission } from "@shared/auth/account-permissions.ts";
import { validator } from "@shared/middleware/validator.ts";
import { MCP_USER_ID_HEADER, mcpUserId } from "@shared/registry/mcp.ts";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import {
    type AuthEnv,
    accountRateLimit,
    auth,
    sessionTokenRateLimit,
} from "../middleware/auth.ts";

const ConnectionSchema = z.object({
    id: z.string(),
    toolkit: z.string(),
    name: z.string().nullable(),
    description: z.string().optional(),
    logo: z.string().nullable(),
    alias: z.string().nullable(),
    status: z.string(),
});
const ToolkitSchema = z.object({
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    logo: z.string().nullable(),
});
const SearchSchema = z.object({
    search: z.string().trim().max(100).optional(),
});
const ConnectSchema = z
    .object({
        toolkit: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .regex(/^[a-z0-9_-]+$/i),
    })
    .strict();

function composioRequest(
    c: Context<Env & AuthEnv>,
    path: string,
    init?: RequestInit,
) {
    const user = c.var.auth.requireUser();
    const headers = new Headers(init?.headers);
    // An app's key sees only the accounts connected through that app.
    headers.set(MCP_USER_ID_HEADER, mcpUserId(user.id, c.var.auth.apiKey));
    if (init?.body) headers.set("Content-Type", "application/json");
    return c.env.COMPOSIO_MCP.fetch(
        new Request(`https://composio.internal${path}`, {
            ...init,
            headers,
        }),
    );
}

async function forwardComposioResponse(response: Response): Promise<Response> {
    if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
            message?: string;
        } | null;
        throw new HTTPException(response.status as ContentfulStatusCode, {
            message: body?.message || "Connected apps request failed",
        });
    }
    return new Response(response.body, response);
}

// Every route below needs a user-owned key with `account:keys`.
const authErrors = {
    401: { description: "Unauthorized" },
    403: {
        description:
            "Permission denied - API key missing `account:keys` permission",
    },
};

export const integrationsRoutes = new Hono<Env>()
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
            summary: "List Connected Apps",
            responses: {
                ...authErrors,
                200: {
                    description: "Connected app accounts",
                    content: {
                        "application/json": {
                            schema: resolver(
                                z.object({ data: z.array(ConnectionSchema) }),
                            ),
                        },
                    },
                },
            },
        }),
        async (c) =>
            forwardComposioResponse(await composioRequest(c, "/connections")),
    )
    .get(
        "/toolkits",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Search Connectable Apps",
            responses: {
                ...authErrors,
                200: {
                    description: "Connectable apps",
                    content: {
                        "application/json": {
                            schema: resolver(
                                z.object({ data: z.array(ToolkitSchema) }),
                            ),
                        },
                    },
                },
            },
        }),
        validator("query", SearchSchema),
        async (c) => {
            const search = c.req.valid("query").search;
            const query = search ? `?search=${encodeURIComponent(search)}` : "";
            return forwardComposioResponse(
                await composioRequest(c, `/toolkits${query}`),
            );
        },
    )
    .post(
        "/",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Connect App",
            responses: {
                ...authErrors,
                200: { description: "Hosted authentication URL" },
            },
        }),
        validator("json", ConnectSchema),
        async (c) => {
            const callbackUrl = new URL(
                "/account#connectors",
                c.env.BETTER_AUTH_URL,
            );
            return forwardComposioResponse(
                await composioRequest(c, "/connections", {
                    method: "POST",
                    body: JSON.stringify({
                        toolkit: c.req.valid("json").toolkit,
                        callbackUrl: callbackUrl.toString(),
                    }),
                }),
            );
        },
    )
    .delete(
        "/:id",
        describeRoute({
            tags: ["👤 Account"],
            summary: "Disconnect App",
            responses: {
                204: { description: "App disconnected" },
                ...authErrors,
            },
        }),
        async (c) =>
            forwardComposioResponse(
                await composioRequest(
                    c,
                    `/connections/${encodeURIComponent(c.req.param("id"))}`,
                    { method: "DELETE" },
                ),
            ),
    );
