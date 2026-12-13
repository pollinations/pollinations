// Copied beside the Vite entry point. Expose only public reads and the
// isolated Enter login, with no arbitrary client IDs or callbacks.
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

async function previewLogin(request, env, ctx) {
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
        if (pathname === "/api/auth/callback/google") {
            return worker.fetch(request, env, ctx);
        }
        if (pathname !== "/" && pathname !== "/error") return;
        const session = await worker.fetch(
            new Request(new URL("/api/auth/get-session", url), request),
            env,
            ctx,
        );
        if (!session.ok)
            return new Response("Session check failed", {
                status: 503,
                headers,
            });
        const user = (await session.json())?.user;
        const signedIn =
            user?.email?.toLowerCase() === env.STAGING_ALLOWED_EMAILS;
        const error = pathname === "/error" || url.searchParams.has("error");
        const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pollinations · Staging</title>
<style>body{font:18px system-ui;max-width:28rem;margin:14vh auto;padding:1.5rem;color:#1b271c;background:#f8faf5}button{background:#1b271c;color:white;border:0;border-radius:2rem;padding:.8rem 1.4rem;font:inherit;cursor:pointer}</style>
<main><small>Pollinations · Isolated staging</small>
<h1>${signedIn ? "Signed in" : "Test sign-in"}</h1>
<p>${error ? "Sign-in failed. Use an invited Google account." : signedIn ? "Your staging session is active." : "Only invited Google accounts can sign in."}</p>
<form method="post" action="/api/auth/${signedIn ? "sign-out" : "sign-in/social"}">
<button>${signedIn ? "Sign out" : "Continue with Google"}</button></form></main></html>`;
        return new Response(page, {
            headers: {
                ...headers,
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy":
                    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
            },
        });
    }
    const login = pathname === "/api/auth/sign-in/social";
    if (
        request.method !== "POST" ||
        search ||
        (!login && pathname !== "/api/auth/sign-out")
    )
        return;
    if (request.headers.get("Origin") !== url.origin)
        return new Response(null, { status: 403, headers });
    // Both destinations and the provider are fixed, regardless of form data.
    const post = new Request(request, {
        method: "POST",
        body: JSON.stringify(
            login
                ? { provider: "google", callbackURL: `${env.BETTER_AUTH_URL}/` }
                : {},
        ),
    });
    post.headers.set("Content-Type", "application/json");
    const response = await worker.fetch(post, env, ctx);
    if (!response.ok) return response;
    const location = login ? response.headers.get("Location") : "/";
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

export default {
    async fetch(request, env, ctx) {
        const { pathname, search } = new URL(request.url);
        const allowed = routes[env.PREVIEW_SERVICE];
        const headers = { "X-Robots-Tag": "noindex, nofollow" };
        if (
            env.PREVIEW_SERVICE === "enter" &&
            env.BETTER_AUTH_SECRET &&
            env.GOOGLE_CLIENT_ID &&
            env.GOOGLE_CLIENT_SECRET &&
            !request.headers.has("Authorization")
        ) {
            const response = await previewLogin(request, env, ctx);
            if (response) return response;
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
