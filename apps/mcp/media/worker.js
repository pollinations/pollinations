import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
    createMCPResponse,
    createTextContent,
    fetchJsonWithAuth,
    fetchResponseWithAuth,
} from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";

const MEDIA_ORIGIN = "https://media.pollinations.ai";

function json(value) {
    return createMCPResponse([createTextContent(value, true)]);
}

function mediaId(value) {
    const trimmed = value.trim();
    const id = trimmed.startsWith(MEDIA_ORIGIN)
        ? new URL(trimmed).pathname.slice(1).split("/")[0]
        : trimmed.replace(/^\/+/, "").split("/")[0];
    if (!/^[A-Za-z0-9._-]{1,256}$/.test(id)) {
        throw new Error("Invalid media ID or URL");
    }
    return id;
}

function buildServer() {
    const server = new McpServer(
        { name: "media-mcp", title: "Media Library MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "media_library",
        {
            description:
                "List your Pollinations media library (uploads and generated files) with URLs and expiresAt timestamps. Requires a user-owned sk_ key.",
            inputSchema: z.object({
                limit: z.number().int().min(1).max(100).optional(),
                q: z.string().max(200).optional(),
                source: z.enum(["uploaded", "generated"]).optional(),
                type: z.string().max(32).optional(),
                cursor: z.string().max(1000).optional(),
            }),
        },
        async (args, context) => {
            const params = new URLSearchParams();
            for (const [key, value] of Object.entries(args)) {
                if (value !== undefined) params.set(key, String(value));
            }
            const query = params.size ? `?${params}` : "";
            return json(
                await fetchJsonWithAuth(
                    `${MEDIA_ORIGIN}/media/mine${query}`,
                    { headers: { accept: "application/json" } },
                    context,
                ),
            );
        },
    );

    server.registerTool(
        "media_extend",
        {
            description:
                "Renew a media file with 15 days or less remaining. Pass the storedAt value returned by media_library.",
            inputSchema: z.object({
                id: z.string().min(1).max(512),
                storedAt: z.iso.datetime(),
            }),
        },
        async ({ id, storedAt }, context) =>
            json(
                await fetchJsonWithAuth(
                    `${MEDIA_ORIGIN}/media/${encodeURIComponent(mediaId(id))}/extend`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ storedAt }),
                    },
                    context,
                ),
            ),
    );

    server.registerTool(
        "media_delete",
        {
            description:
                "Delete an upload you own (removes the file immediately) or hide a generated file from your library with hideGenerated=true.",
            inputSchema: z.object({
                id: z.string().min(1).max(512),
                hideGenerated: z.boolean().optional(),
            }),
        },
        async ({ id, hideGenerated }, context) => {
            const safeId = mediaId(id);
            const path = hideGenerated
                ? `${MEDIA_ORIGIN}/media/mine/${encodeURIComponent(safeId)}`
                : `${MEDIA_ORIGIN}/media/${encodeURIComponent(safeId)}`;
            const response = await fetchResponseWithAuth(
                path,
                { method: "DELETE" },
                context,
            );
            if (response.status === 204) return json({ deleted: true, id: safeId });
            const text = await response.text();
            return json(text ? JSON.parse(text) : { deleted: true, id: safeId });
        },
    );

    server.registerTool(
        "media_inspect",
        {
            description:
                "Inspect a public media URL or ID with a HEAD request (content type, size, cache headers).",
            inputSchema: z.object({ id: z.string().min(1).max(512) }),
        },
        async ({ id }, context) => {
            const safeId = mediaId(id);
            const response = await fetchResponseWithAuth(
                `${MEDIA_ORIGIN}/${encodeURIComponent(safeId)}`,
                { method: "HEAD" },
                context,
            );
            return json({
                id: safeId,
                url: `${MEDIA_ORIGIN}/${safeId}`,
                contentType: response.headers.get("content-type"),
                contentLength: response.headers.get("content-length"),
                cacheControl: response.headers.get("cache-control"),
                lastModified: response.headers.get("last-modified"),
            });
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
                name: "media-mcp",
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
