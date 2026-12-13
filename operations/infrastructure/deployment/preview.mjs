// Copied beside the Vite entry point. Until staging has its own credentials,
// expose only these public reads, with no arbitrary client IDs or callbacks.
import worker from "./index.js";

export * from "./index.js";

const routes = {
    enter: [
        "/.well-known/oauth-authorization-server",
        "/api/status-notice",
        "/api/app-lookup?client_id=pk_example",
        "/api/account/balance",
    ],
    gen: [
        "/.well-known/oauth-protected-resource",
        "/account/balance",
        "/models",
        "/v1/models",
        "/docs/llm.txt",
    ],
};

export default {
    async fetch(request, env, ctx) {
        const { pathname, search } = new URL(request.url);
        const allowed = routes[env.PREVIEW_SERVICE];
        const headers = { "X-Robots-Tag": "noindex, nofollow" };
        if (
            request.method !== "GET" ||
            request.headers.has("Authorization") ||
            request.headers.has("Cookie")
        ) {
            return new Response(null, { status: 403, headers });
        }
        if (pathname === "/" && !search) {
            return Response.json(
                { staging: env.PREVIEW_SERVICE, routes: allowed },
                { headers },
            );
        }
        // The interactive documentation needs the other services' schemas
        // and a registered OAuth client. Serve Gen's text reference for now.
        if (env.PREVIEW_SERVICE === "gen" && pathname === "/docs" && !search) {
            return Response.redirect(
                new URL("/docs/llm.txt", request.url),
                302,
            );
        }
        if (!allowed.includes(pathname + search)) {
            return new Response(null, { status: 404, headers });
        }
        const response = await worker.fetch(request, env, ctx);
        const result = new Response(response.body, response);
        result.headers.set("X-Robots-Tag", headers["X-Robots-Tag"]);
        return result;
    },
};
