// Copied beside the Vite entry point. Keep payments, provider
// linking, and account deletion closed while testing the account dashboard.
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

async function dashboard(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.BETTER_AUTH_URL) return;
    const { pathname, search } = url;
    const headers = {
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        // A no-referrer form POST sends Origin: null and fails the check below.
        "Referrer-Policy": "same-origin",
    };
    if (request.method === "GET") {
        if (
            pathname.startsWith("/assets/") ||
            /^\/(?:favicon[\w.-]*|apple-touch-icon[\w.-]*|manifest\.webmanifest)$/.test(
                pathname,
            )
        ) {
            return env.DASHBOARD.fetch(request);
        }
        if (
            pathname === "/api/auth/get-session" &&
            request.headers.get("Sec-Fetch-Site") === "same-origin"
        ) {
            return worker.fetch(request, env, ctx);
        }
        if (
            pathname === "/api/account/media" &&
            request.headers.get("Sec-Fetch-Site") === "same-origin"
        )
            return worker.fetch(request, env, ctx);
        if (pathname === "/api/auth/callback/google") {
            return worker.fetch(request, env, ctx);
        }
        const pageRequest = pathname === "/account" || pathname === "/keys";
        if (!pageRequest && pathname !== "/" && pathname !== "/error") return;
        const session = await worker.fetch(
            new Request(new URL("/api/auth/get-session", url), request),
            env,
            ctx,
        );
        if (!session.ok && session.status !== 403)
            return new Response("Session check failed", {
                status: 503,
                headers,
            });
        // Enter rechecks the invitation. A removed user can choose another account.
        const user = session.ok && (await session.json())?.user;
        if (user) {
            if (!pageRequest)
                return Response.redirect(new URL("/account", url), 302);
            const asset = await env.DASHBOARD.fetch(request);
            const response = new Response(asset.body, asset);
            for (const [name, value] of Object.entries(headers))
                response.headers.set(name, value);
            response.headers.set(
                "Content-Security-Policy",
                `default-src 'self'; connect-src 'self' ${env.GEN_BASE_URL}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://lh3.googleusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
            );
            return response;
        }
        const error = pathname === "/error" || url.searchParams.has("error");
        const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pollinations · Staging</title>
<style>body{font:18px system-ui;max-width:28rem;margin:14vh auto;padding:1.5rem;color:#1b271c;background:#f8faf5}button{background:#1b271c;color:white;border:0;border-radius:2rem;padding:.8rem 1.4rem;font:inherit;cursor:pointer}</style>
<main><small>Pollinations · Isolated staging</small>
<h1>Test sign-in</h1>
<p>${error ? "Sign-in failed. Use an invited Google account." : "Only invited Google accounts can sign in."}</p>
<form method="post" action="/api/auth/sign-in/social">
<button>Continue with Google</button></form></main></html>`;
        return new Response(page, {
            headers: {
                ...headers,
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy":
                    // Chromium checks the redirect from the local form POST, too.
                    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com",
            },
        });
    }
    if (request.method !== "POST" || search) return;
    if (request.headers.get("Origin") !== url.origin)
        return new Response(null, { status: 403, headers });
    if (
        pathname === "/api/session-token" ||
        pathname === "/api/auth/sign-out"
    ) {
        return worker.fetch(request, env, ctx);
    }
    if (pathname !== "/api/auth/sign-in/social") return;
    // Both destinations and the provider are fixed, regardless of form data.
    const post = new Request(request, {
        method: "POST",
        body: JSON.stringify({
            provider: "google",
            callbackURL: `${env.BETTER_AUTH_URL}/account`,
        }),
    });
    post.headers.set("Content-Type", "application/json");
    const response = await worker.fetch(post, env, ctx);
    if (!response.ok) return response;
    const location = response.headers.get("Location");
    if (!location)
        return new Response("Sign-in unavailable", { status: 503, headers });
    const redirect = new Response(null, {
        status: 303,
        headers: response.headers,
    });
    redirect.headers.set("Location", location);
    redirect.headers.set("Cache-Control", "private, no-store");
    return redirect;
}

// Gen forwards these calls through the ENTER binding, adding /api to the path.
// Both layers keep their usual authentication, permissions and rate limits.
function accountRoute(request, env, pathname) {
    const path =
        env.PREVIEW_SERVICE === "gen"
            ? pathname
            : pathname.replace(/^\/api\//, "/");
    const origin = request.headers.get("Origin");
    if (origin && origin !== env.BETTER_AUTH_URL) return false;
    const method =
        request.method === "OPTIONS"
            ? request.headers.get("Access-Control-Request-Method")
            : request.method;
    if (method === "GET")
        return [
            "/account/profile",
            "/account/balance",
            "/account/apps",
            "/account/keys",
            "/account/key",
        ].includes(path);
    if (method === "POST")
        return (
            path === "/account/keys" ||
            /^\/account\/keys\/[\w-]+\/rotate$/.test(path)
        );
    return (
        (method === "DELETE" || method === "PATCH") &&
        /^\/account\/keys\/[\w-]+$/.test(path)
    );
}

export default {
    ...worker,
    async fetch(request, env, ctx) {
        const { pathname, search } = new URL(request.url);
        // Validate the invitation even on a cache hit, before Gen checks billing.
        const authorization = request.headers.get("Authorization") ?? "";
        if (
            env.PREVIEW_SERVICE === "gen" &&
            env.PREVIEW_GENERATION === "on" &&
            request.method === "POST" &&
            !search &&
            !request.headers.has("Cookie") &&
            ["/v1/chat/completions", "/v1/images/generations"].includes(
                pathname,
            ) &&
            /^Bearer sk_\S+$/.test(authorization)
        ) {
            const check = await env.ENTER.fetch(
                new URL("/api/account/key", env.BETTER_AUTH_URL),
                { headers: { authorization } },
            );
            if (!check.ok) return check;
            await check.body?.cancel();
            return worker.fetch(request, env, ctx);
        }
        const allowed = routes[env.PREVIEW_SERVICE];
        const headers = { "X-Robots-Tag": "noindex, nofollow" };
        if (
            env.PREVIEW_SERVICE === "enter" &&
            env.BETTER_AUTH_SECRET &&
            env.GOOGLE_CLIENT_ID &&
            env.GOOGLE_CLIENT_SECRET &&
            !request.headers.has("Authorization")
        ) {
            const response = await dashboard(request, env, ctx);
            if (response) return response;
        }
        if (
            !search &&
            !request.headers.has("Cookie") &&
            accountRoute(request, env, pathname)
        ) {
            return worker.fetch(request, env, ctx);
        }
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
