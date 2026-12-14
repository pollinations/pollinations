// Copied beside the Vite entry point. Keep payments, provider
// linking, and account deletion closed while testing the account dashboard.
import worker from "./index.js";
import { dashboardPaths, enterPages } from "./staging-pages.mjs";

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
    if (request.method === "GET" && pathname === "/sign-in") {
        const next = url.searchParams.get("next");
        const target = dashboardPaths.includes(next) ? next : "/account";
        return Response.redirect(new URL(target, url), 302);
    }
    const headers = {
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "same-origin",
    };
    // Private image links use the same host-only session as the library.
    const image = /^\/api\/account\/media\/([a-f0-9]{64})$/.exec(pathname);
    if (image && !search && ["GET", "HEAD"].includes(request.method)) {
        const missing = () => new Response(null, { status: 404, headers });
        const cookie = request.headers.get("Cookie");
        if (!cookie) return missing();
        const result = await worker.fetch(
            new Request(new URL("/api/auth/get-session", url), {
                headers: { Cookie: cookie },
            }),
            env,
            ctx,
        );
        if (!result.ok) return missing();
        const session = await result.json();
        if (!session?.user || session.user.banned) return missing();
        const file = await env.MEDIA.fetch(
            new Request(`https://media.pollinations.dev/${image[1]}`, {
                method: request.method,
            }),
        );
        const type = file.headers.get("content-type")?.split(";")[0];
        if (
            !file.ok ||
            !type ||
            !/^image\/(jpeg|png|webp|gif|avif)$/.test(type)
        ) {
            await file.body?.cancel();
            return missing();
        }
        return new Response(file.body, {
            headers: {
                ...headers,
                "Content-Type": type,
                "Content-Security-Policy": "default-src 'none'; sandbox",
                "X-Content-Type-Options": "nosniff",
            },
        });
    }
    const page = enterPages.includes(pathname);
    if (request.method === "GET") {
        if (
            pathname.startsWith("/assets/") ||
            /^\/(?:payment-icons|brand-logos)\/[\w.-]+\.svg$/.test(pathname) ||
            /^\/(?:favicon[\w.-]*|apple-touch-icon[\w.-]*|manifest\.webmanifest)$/.test(
                pathname,
            )
        )
            return env.DASHBOARD.fetch(request);
        if (
            pathname === "/api/auth/callback/google" ||
            pathname === "/api/auth/callback/github"
        ) {
            const response = await worker.fetch(request, env, ctx);
            if (response.status < 400) return response;
            // A failed browser callback must never render an API error body.
            await response.body?.cancel();
            return new Response(null, {
                status: 303,
                headers: { ...headers, Location: "/error" },
            });
        }
        const browserApi =
            (pathname === "/api/auth/get-session" ||
                pathname === "/api/account/media") &&
            request.headers.get("Sec-Fetch-Site") === "same-origin";
        if (!page && !browserApi) return;
    } else {
        if (
            request.method !== "POST" ||
            search ||
            ![
                "/api/session-token",
                "/api/auth/sign-out",
                "/api/auth/sign-in/social",
            ].includes(pathname)
        )
            return;
        if (request.headers.get("Origin") !== url.origin)
            return new Response(null, { status: 403, headers });
    }

    if (page) {
        const asset = await env.DASHBOARD.fetch(request);
        const response = new Response(asset.body, asset);
        for (const [name, value] of Object.entries(headers))
            response.headers.set(name, value);
        response.headers.set(
            "Content-Security-Policy",
            `default-src 'self'; connect-src 'self' ${env.GEN_BASE_URL} https://raw.githubusercontent.com/pollinations/pollinations/refs/heads/news/operations/social/news/data/index.json; style-src 'self' 'unsafe-inline'; img-src 'self' https://media.pollinations.dev https://pollinations.dev data: https://lh3.googleusercontent.com https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
        );
        return response;
    }
    if (pathname !== "/api/auth/sign-in/social")
        return worker.fetch(request, env, ctx);

    // Rebuild Better Auth's input. No arbitrary callbacks, linking or providers.
    const input = await request.json().catch(() => null);
    if (input?.provider !== "google" && input?.provider !== "github")
        return new Response(null, { status: 403, headers });
    // Only return to a known dashboard page on this Enter origin.
    const target = URL.parse(input.callbackURL);
    const next =
        target?.pathname === "/sign-in"
            ? target.searchParams.get("next")
            : target?.pathname;
    const callbackURL =
        url.origin +
        (target?.origin === url.origin && dashboardPaths.includes(next)
            ? next
            : "/account");
    const post = new Request(request, {
        body: JSON.stringify({ provider: input.provider, callbackURL }),
    });
    post.headers.set("Content-Type", "application/json");
    return worker.fetch(post, env, ctx);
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
        // Validate the key even on a cache hit, before Gen checks billing.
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
