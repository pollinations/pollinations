import {
    buildServer,
    createMcpHandler,
    readRequestBody,
} from "../../../packages/mcp/src/server.js";
import { clientBucket } from "../../../shared/client-ip.ts";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { writeRateLimitRefusal } from "../../../shared/rate-limit-metrics.ts";

const mcpHandler = createMcpHandler(() => buildServer(), {
    legacy: "stateless",
    onerror: () => console.error("MCP transport failed"),
});

function readBearerToken(request) {
    const authorization = request.headers.get("authorization");
    if (!authorization) return null;

    const [scheme, token] = authorization.trim().split(/\s+/, 2);
    if (scheme?.toLowerCase() !== "bearer" || !token) {
        return null;
    }
    return token;
}

function unauthorizedResponse() {
    return Response.json(
        {
            error: "unauthorized",
            message: "Send a Pollinations API key as a bearer token.",
        },
        {
            status: 401,
            headers: {
                "WWW-Authenticate": 'Bearer realm="mcp.pollinations.ai"',
            },
        },
    );
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        if (url.pathname === "/health" && request.method === "GET") {
            return Response.json({
                name: "pollinations-mcp",
                transport: "streamable-http",
                endpoint: "/",
                stateless: true,
            });
        }

        if (url.pathname !== "/") {
            return new Response("Not found", { status: 404 });
        }

        // Tool calls carry the caller's key to Gen, and so to Enter's D1, from
        // Cloudflare's shared Workers IP, so cap each client here.
        const client = clientBucket(request.headers);
        if (
            client &&
            !(await env.IP_RATE_LIMITER.limit({ key: client })).success
        ) {
            writeRateLimitRefusal(env, request, "/", "IP_RATE_LIMITER");
            return Response.json(
                {
                    error: "rate_limited",
                    message: "Too many requests. Please slow down.",
                },
                { status: 429, headers: { "Retry-After": "10" } },
            );
        }

        const token = readBearerToken(request);
        if (!token) return unauthorizedResponse();

        const body = await readMcpRequestBody(request, readRequestBody);
        if (body instanceof Response) return body;

        return mcpHandler.fetch(request, {
            ...body,
            authInfo: {
                token,
                clientId: "pollinations-api-key",
                scopes: [],
            },
        });
    },
};
