import worker from "./index.js";
import { dashboardPaths, enterPages, mcpIds } from "./staging-pages.mjs";

export * from "./index.js";

const routes = {
    enter: [
        "/.well-known/oauth-authorization-server",
        "/api/status-notice",
        "/api/docs/open-api/generate-schema",
        "/api/app-lookup?client_id=pk_example",
        "/api/account/balance",
    ],
    gen: [
        "/.well-known/oauth-protected-resource",
        "/account/balance",
        "/models",
        "/models?reliability=all",
        "/v1/models",
        "/models/stats",
    ],
};

const website = "https://pollinations.dev";
const play = `${website}/play`;

// Enter validates the registered redirect, key ownership and PKCE. Limit
// the public consent page to Play, including the router's normalized aliases.
function playRequest(url, clientId) {
    const p = url.searchParams;
    // The SDK sends seven fields. TanStack mirrors the app and redirect on reload.
    const expected =
        7 + Number(p.has("app_key")) + Number(p.has("redirect_url"));
    return (
        url.pathname === "/authorize" &&
        p.size === expected &&
        p.get("client_id") === clientId &&
        p.get("redirect_uri") === play &&
        (!p.has("app_key") || p.get("app_key") === clientId) &&
        (!p.has("redirect_url") || p.get("redirect_url") === play) &&
        p.get("response_type") === "code" &&
        !!p.get("state") &&
        p.get("code_challenge_method") === "S256" &&
        /^[\w-]{43}$/.test(p.get("code_challenge") ?? "") &&
        ["profile usage", '["profile","usage"]'].includes(p.get("scope"))
    );
}

// Device consent never accepts an OAuth redirect. The router can add an empty alias.
function deviceConsent({ pathname, searchParams: p }) {
    return (
        pathname === "/authorize" &&
        /^[A-Z0-9]{8}$/.test(p.get("user_code") ?? "") &&
        !p.get("redirect_url") &&
        [...p.keys()].every(
            (k) =>
                [
                    "user_code",
                    "scope",
                    "models",
                    "budget",
                    "expiry",
                    "redirect_url",
                ].includes(k) && p.getAll(k).length === 1,
        )
    );
}

function sandbox(env) {
    return (
        env.STRIPE_MODE === "sandbox" &&
        /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY) &&
        env.STRIPE_PUBLISHABLE_KEY?.startsWith("pk_test_") &&
        env.STRIPE_WEBHOOK_SECRET &&
        env.STRIPE_SUCCESS_URL === env.BETTER_AUTH_URL
    );
}

async function dashboard(request, url, env, ctx) {
    if (url.origin !== env.BETTER_AUTH_URL) return;
    const { pathname, search, searchParams } = url;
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

    const origin = request.headers.get("Origin");
    const sameOrigin = origin === url.origin;
    const route = `${request.method} ${pathname}`;
    const post = request.method === "POST";
    const read = request.method === "GET";
    const denied = () => new Response(null, { status: 403, headers });
    if (
        read &&
        pathname === "/api/app-lookup" &&
        searchParams.size === 2 &&
        searchParams.get("client_id") === env.PLAY_CLIENT_ID &&
        searchParams.get("redirect_uri") === play
    )
        return worker.fetch(request, env, ctx);
    if (
        route === "POST /api/device/code" ||
        route === "POST /api/device/token"
    ) {
        if (origin || search || request.headers.has("Cookie")) return denied();
        return worker.fetch(request, env, ctx);
    }
    if (post && pathname === "/api/oauth/token") {
        if (
            origin !== website ||
            request.headers.has("Cookie") ||
            !request.headers
                .get("Content-Type")
                ?.startsWith("application/x-www-form-urlencoded")
        )
            return denied();
        const body = new URLSearchParams(await request.clone().text());
        if (
            body.get("grant_type") !== "authorization_code" ||
            body.get("client_id") !== env.PLAY_CLIENT_ID ||
            body.get("redirect_uri") !== play ||
            new Set(body.keys()).size !== body.size
        )
            return denied();
        return worker.fetch(request, env, ctx);
    }
    if (post && pathname === "/api/oauth/code") {
        if (!sameOrigin) return denied();
        const body = await request
            .clone()
            .json()
            .catch(() => null);
        if (body?.clientId !== env.PLAY_CLIENT_ID || body?.redirectUri !== play)
            return denied();
        return worker.fetch(request, env, ctx);
    }
    if (pathname.startsWith("/api/stripe/") && sandbox(env)) {
        // Never expose the internal automatic top-up trigger.
        if (read) return worker.fetch(request, env, ctx);
        if (!sameOrigin || !request.headers.has("Cookie")) return denied();
        if (
            route === "POST /api/stripe/billing/portal" ||
            route === "PATCH /api/stripe/auto-top-up" ||
            /^POST \/api\/stripe\/checkout\/[\w-]+\/session$/.test(route)
        )
            return worker.fetch(request, env, ctx);
        return denied();
    }
    if (route === "POST /api/webhooks/stripe" && sandbox(env))
        return worker.fetch(request, env, ctx);
    if (
        route === "GET /api/quests/catalog" ||
        route === "GET /api/quests/standings"
    )
        return worker.fetch(request, env, ctx);
    if (
        sameOrigin &&
        !search &&
        (/^POST \/api\/account\/media\/[a-f0-9]{64}\/(remove|extend)$/.test(
            route,
        ) ||
            (request.method === "DELETE" && image))
    )
        return worker.fetch(request, env, ctx);
    const page =
        read &&
        (enterPages.includes(pathname) ||
            deviceConsent(url) ||
            playRequest(url, env.PLAY_CLIENT_ID));
    if (read) {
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
            (pathname === "/api/device/info" ||
                pathname === "/api/auth/get-session" ||
                pathname === "/api/auth/list-accounts" ||
                pathname === "/api/account/media") &&
            request.headers.get("Sec-Fetch-Site") === "same-origin";
        if (!page && !browserApi) return;
    } else {
        if (
            !post ||
            search ||
            ![
                "/api/device/approve",
                "/api/device/deny",
                "/api/session-token",
                "/api/auth/sign-out",
                "/api/auth/sign-in/social",
            ].includes(pathname)
        )
            return;
        if (!sameOrigin) return denied();
    }

    if (page) {
        const asset = await env.DASHBOARD.fetch(request);
        const response = new Response(asset.body, asset);
        for (const [name, value] of Object.entries(headers))
            response.headers.set(name, value);
        response.headers.set(
            "Content-Security-Policy",
            `default-src 'self'; connect-src 'self' https://api.stripe.com https://checkout.stripe.com ${env.GEN_BASE_URL} https://raw.githubusercontent.com/pollinations/pollinations/refs/heads/news/operations/social/news/data/index.json; script-src 'self' https://js.stripe.com; frame-src https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com; style-src 'self' 'unsafe-inline'; img-src 'self' https://media.pollinations.dev https://pollinations.dev data: https://lh3.googleusercontent.com https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://checkout.stripe.com`,
        );
        return response;
    }
    if (pathname !== "/api/auth/sign-in/social")
        return worker.fetch(request, env, ctx);

    // Rebuild Better Auth's input. No arbitrary callbacks, linking or providers.
    const input = await request.json().catch(() => null);
    if (input?.provider !== "google" && input?.provider !== "github")
        return denied();
    // Only return to a known dashboard page on this Enter origin.
    const target = URL.parse(input.callbackURL);
    const next =
        target?.pathname === "/sign-in"
            ? target.searchParams.get("next")
            : target?.pathname;
    const callbackURL =
        target?.origin === url.origin &&
        (deviceConsent(target) ||
            target.pathname === "/device" ||
            playRequest(target, env.PLAY_CLIENT_ID) ||
            ["/edit-key", "/top-up"].includes(target.pathname))
            ? target.href
            : url.origin +
              (target?.origin === url.origin && dashboardPaths.includes(next)
                  ? next
                  : "/account");
    const social = new Request(request, {
        body: JSON.stringify({ provider: input.provider, callbackURL }),
    });
    social.headers.set("Content-Type", "application/json");
    return worker.fetch(social, env, ctx);
}

// Gen forwards these calls through the ENTER binding, adding /api to the path.
// Both layers keep their usual authentication, permissions and rate limits.
function accountRoute(path, method, origin, enter) {
    if (origin === website)
        return (
            method === "GET" &&
            /^\/account\/(profile|balance|key(?:\/usage)?)$/.test(path)
        );
    if (origin && origin !== enter) return false;
    // Leave read-only account operations to Enter. Media requires a browser
    // session and is handled separately above. Writes stay opt-in.
    if (method === "GET")
        return /^\/account\/(?!media(?:\/|$))[\w-]+(?:\/[\w-]+)*$/.test(path);
    if (method === "POST")
        return (
            path === "/account/integrations" ||
            path === "/account/quests/check" ||
            /^\/account\/quests\/rewards\/[\w-]+\/claim$/.test(path) ||
            /^\/account\/keys(?:\/[\w-]+\/rotate)?$/.test(path)
        );
    if (method === "DELETE" && /^\/account\/integrations\/[\w-]+$/.test(path))
        return true;
    return (
        (method === "DELETE" || method === "PATCH") &&
        /^\/account\/keys\/[\w-]+$/.test(path)
    );
}

// Only the dashboard and polli lifecycle. Gen owns authentication, capacity and billing.
function sandboxRoute(path, method) {
    if (method === "GET")
        return /^\/alpha\/e2b\/(pricing|v2\/sandboxes|sandboxes\/[a-z0-9-]+(?:\/logs)?)$/.test(
            path,
        );
    if (method === "POST")
        return /^\/alpha\/e2b\/sandboxes(?:\/[a-z0-9-]+\/(connect|pause|timeout))?$/.test(
            path,
        );
    return (
        method === "DELETE" &&
        /^\/alpha\/e2b\/sandboxes\/[a-z0-9-]+$/.test(path)
    );
}

export default {
    ...worker,
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const { pathname, search, searchParams } = url;
        const origin = request.headers.get("Origin");
        const authorization = request.headers.get("Authorization") ?? "";
        const gen = env.PREVIEW_SERVICE === "gen";
        const preflight = request.method === "OPTIONS";
        const method = preflight
            ? request.headers.get("Access-Control-Request-Method")
            : request.method;
        const bearer = /^Bearer sk_\S+$/.test(authorization);
        const browser = origin === website || origin === env.BETTER_AUTH_URL;
        const noCookie = !request.headers.has("Cookie");
        // MCP tools use the model catalog from a Worker, without a browser Origin.
        if (
            gen &&
            noCookie &&
            !origin &&
            request.method === "GET" &&
            (bearer || (!search && !request.headers.has("Authorization"))) &&
            /^\/(?:(?:text|image|audio|video|embeddings|3d)\/)?models$/.test(
                pathname,
            ) &&
            ![...searchParams.keys()].some((k) => /^(key|api_key)$/i.test(k))
        ) {
            const response = await worker.fetch(request, env, ctx);
            const result = new Response(response.body, response);
            result.headers.set("X-Robots-Tag", "noindex, nofollow");
            return result;
        }
        if (gen && noCookie && !search) {
            // Only advertise bound servers. Gen owns authentication, holds and billing.
            if (
                pathname === "/mcp" &&
                request.method === "GET" &&
                (!request.headers.has("Authorization") || bearer)
            ) {
                const response = await worker.fetch(request, env, ctx);
                if (!response.ok) return response;
                const { data } = await response.json();
                return Response.json(
                    {
                        data: data.filter((server) =>
                            mcpIds.includes(server.id),
                        ),
                    },
                    {
                        headers: {
                            "X-Robots-Tag": "noindex, nofollow",
                            "Access-Control-Allow-Origin": "*",
                        },
                    },
                );
            }
            if (
                env.PREVIEW_GENERATION === "on" &&
                method === "POST" &&
                (!origin || browser) &&
                (bearer || (browser && preflight)) &&
                mcpIds.some((id) => pathname === `/mcp/${id}`)
            )
                return worker.fetch(request, env, ctx);
            const session =
                preflight || authorization.startsWith("Bearer sess_");
            if (
                browser &&
                method === "GET" &&
                pathname === "/models" &&
                (session || bearer)
            )
                return worker.fetch(request, env, ctx);
            if (
                ((origin === env.BETTER_AUTH_URL && session) ||
                    (!origin && bearer)) &&
                sandboxRoute(pathname, method)
            )
                return worker.fetch(request, env, ctx);
        }

        // Play sends an Authorization header, including for image GETs.
        // Never allow a URL key or skip Enter on a generation cache hit.
        // Gen validates scalar image options. Reference media stays disabled.
        const image =
            method === "GET" &&
            /^\/image\/[^/]+$/.test(pathname) &&
            ![...searchParams.keys()].some((k) =>
                /^(?:image$|reference_|key$)/i.test(k),
            );
        const generation =
            image ||
            (method === "POST" &&
                !search &&
                ["/v1/chat/completions", "/v1/images/generations"].includes(
                    pathname,
                ));
        if (
            gen &&
            env.PREVIEW_GENERATION === "on" &&
            noCookie &&
            generation &&
            (!origin || browser) &&
            (bearer || (browser && preflight))
        ) {
            if (preflight) return worker.fetch(request, env, ctx);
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
            const response = await dashboard(request, url, env, ctx);
            if (response) return response;
        }
        const path = gen ? pathname : pathname.replace(/^\/api\//, "/");
        const queryAllowed =
            method === "GET" &&
            /^\/account\/(usage|earnings|integrations\/toolkits)(\/|$)/.test(
                path,
            );
        if (
            noCookie &&
            (gen || pathname.startsWith("/api/")) &&
            (!search || (queryAllowed && !searchParams.has("key"))) &&
            accountRoute(path, method, origin, env.BETTER_AUTH_URL)
        )
            return worker.fetch(request, env, ctx);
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
        // Keep the normal docs UI, API examples and schema on .dev.
        if (gen && (pathname === "/docs" || pathname.startsWith("/docs/"))) {
            const docs = await worker.fetch(request, env, ctx);
            if (!docs.ok) return docs;
            const text = (await docs.text()).replaceAll(
                /(gen|media|enter)\.pollinations\.ai/g,
                "$1.pollinations.dev",
            );
            return new Response(text, {
                headers: {
                    ...headers,
                    "Content-Type":
                        docs.headers.get("Content-Type") ?? "text/plain",
                    "Access-Control-Allow-Origin": "*",
                    "Content-Security-Policy":
                        "connect-src 'self' https://enter.pollinations.dev https://media.pollinations.dev; frame-ancestors 'none'; base-uri 'none'",
                },
            });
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
