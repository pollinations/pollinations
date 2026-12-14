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

const gate = "https://pollinations.dev/auth/enter";
const passPrefix = "__Secure-staging_enter=";

// Each host must clear its own session. Sign out of Enter first, even if
// the 60-second team pass has expired. Never forward cookies between hosts.
async function signOutOfStaging(request, env, ctx, headers) {
    const site = new URL(gate).origin;
    const origin = request.headers.get("Origin");
    if (origin !== site && origin !== env.BETTER_AUTH_URL)
        return new Response(null, { status: 403, headers });

    const result = await worker.fetch(
        new Request(`${env.BETTER_AUTH_URL}/api/auth/sign-out`, {
            method: "POST",
            headers: {
                Cookie: request.headers.get("Cookie") ?? "",
                Origin: env.BETTER_AUTH_URL,
                "Content-Type": "application/json",
            },
            body: "{}",
        }),
        env,
        ctx,
    );
    await result.body?.cancel();
    const responseHeaders = new Headers(headers);
    for (const cookie of result.headers.getSetCookie())
        responseHeaders.append("Set-Cookie", cookie);

    // A cross-origin 307 would lose the Origin the team gate validates.
    const nonce = crypto.randomUUID();
    responseHeaders.set("Content-Type", "text/html; charset=utf-8");
    responseHeaders.set("Referrer-Policy", "strict-origin");
    responseHeaders.set(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${site} 'self'`,
    );
    const action = result.ok ? `${site}/auth/logout` : "/auth/logout";
    const message = result.ok
        ? "Signing out of staging…"
        : "Couldn’t sign out of staging. Please try again.";
    return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign out of staging</title>
<body style="color-scheme:light dark;background:Canvas;color:CanvasText;display:grid;place-items:center;min-height:100dvh;margin:0;font:16px system-ui">
<form method="post" action="${action}" style="text-align:center"><p>${message}</p>
<button type="submit" style="font:inherit;padding:8px 16px;border-radius:20px;cursor:pointer">${result.ok ? "Continue" : "Try again"}</button></form>
${result.ok ? `<script nonce="${nonce}">document.forms[0].submit()</script>` : ""}</body></html>`,
        { status: result.ok ? 200 : 503, headers: responseHeaders },
    );
}

async function dashboard(request, env, ctx, pass) {
    const url = new URL(request.url);
    if (url.origin !== env.BETTER_AUTH_URL) return;
    const { pathname, search } = url;
    // Keep direct sign-in links on the same two destinations as OAuth callbacks.
    if (request.method === "GET" && pathname === "/sign-in") {
        const target =
            url.searchParams.get("next") === "/keys" ? "/keys" : "/account";
        return Response.redirect(new URL(target, url), 302);
    }
    const headers = {
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "same-origin",
    };
    if (pathname === "/auth/logout" && !search && request.method === "POST")
        return signOutOfStaging(request, env, ctx, headers);
    const page = ["/", "/account", "/keys", "/error"].includes(pathname);
    if (request.method === "GET") {
        if (
            pathname.startsWith("/assets/") ||
            /^\/(?:favicon[\w.-]*|apple-touch-icon[\w.-]*|manifest\.webmanifest)$/.test(
                pathname,
            )
        )
            return env.DASHBOARD.fetch(request);
        // OAuth may take longer than the pass. Better Auth verifies the state
        // from the gated sign-in request. Its destination checks the pass again.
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

    // Only the gate has the signing secret. Never send it Enter's session.
    const status = pass
        ? (
              await env.STAGING_GATE.fetch(`${gate}/check`, {
                  headers: { Cookie: pass },
              })
          ).status
        : 403;
    if (status !== 204 && status !== 403)
        return new Response(null, { status: 503, headers });
    if (status === 403) {
        if (!page)
            return new Response(null, {
                status: 403,
                headers: { ...headers, "X-Staging-Team-Required": "1" },
            });
        const invite =
            pathname === "/error" &&
            url.searchParams.get("error") === "staging_is_invite-only";
        const next = invite
            ? "invite"
            : pathname === "/keys" || pathname === "/error"
              ? pathname.slice(1)
              : "account";
        return new Response(null, {
            status: 302,
            headers: { ...headers, Location: `${gate}?next=${next}` },
        });
    }
    if (page) {
        if (pathname === "/")
            return Response.redirect(new URL("/account", url), 302);
        const asset = await env.DASHBOARD.fetch(request);
        const response = new Response(asset.body, asset);
        for (const [name, value] of Object.entries(headers))
            response.headers.set(name, value);
        response.headers.set(
            "Content-Security-Policy",
            `default-src 'self'; connect-src 'self' ${env.GEN_BASE_URL} ${gate}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://lh3.googleusercontent.com https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
        );
        return response;
    }
    if (pathname !== "/api/auth/sign-in/social")
        return worker.fetch(request, env, ctx);

    // Rebuild Better Auth's input. No arbitrary callbacks, linking or providers.
    const input = await request.json().catch(() => null);
    if (input?.provider !== "google" && input?.provider !== "github")
        return new Response(null, { status: 403, headers });
    // Enter's normal login returns to /sign-in?next=… . Only forward
    // the two known dashboard destinations, never a caller-supplied URL.
    const target = URL.parse(input.callbackURL);
    const keys =
        target?.origin === url.origin &&
        (target.pathname === "/keys" ||
            (target.pathname === "/sign-in" &&
                target.searchParams.get("next") === "/keys"));
    const callbackURL = url.origin + (keys ? "/keys" : "/account");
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
        // Browsers send the domain cookie to Gen too. Keep all other cookie
        // restrictions intact and never pass the proof on to either app.
        const cookies = request.headers.get("Cookie")?.split(/;\s*/) ?? [];
        const pass = cookies.find((c) => c.startsWith(passPrefix));
        if (pass) {
            request = new Request(request);
            const rest = cookies.filter((c) => !c.startsWith(passPrefix));
            if (rest.length) request.headers.set("Cookie", rest.join("; "));
            else request.headers.delete("Cookie");
        }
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
            const response = await dashboard(request, env, ctx, pass);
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
