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

function consent(url, env) {
    return deviceConsent(url) || playRequest(url, env.PLAY_CLIENT_ID);
}

// A reload and a provider callback must agree on the same local destination.
function dashboardTarget(target, env) {
    const home = `${env.BETTER_AUTH_URL}/account`;
    if (target?.origin !== env.BETTER_AUTH_URL) return home;
    if (
        consent(target, env) ||
        ["/device", "/edit-key", "/top-up"].includes(target.pathname)
    )
        return target.href;
    const next =
        target.pathname === "/sign-in"
            ? target.searchParams.get("next")
            : target.pathname;
    return dashboardPaths.includes(next) ? env.BETTER_AUTH_URL + next : home;
}

async function dashboard(request, url, env, ctx) {
    if (url.origin !== env.BETTER_AUTH_URL) return;
    const { pathname, search, searchParams } = url;
    const route = `${request.method} ${pathname}`;
    const read = request.method === "GET";
    const origin = request.headers.get("Origin");
    const sameOrigin = origin === url.origin;
    const forward = () => worker.fetch(request, env, ctx);
    if (route === "GET /sign-in")
        return Response.redirect(dashboardTarget(url, env));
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

    const denied = () => new Response(null, { status: 403, headers });
    if (
        read &&
        pathname === "/api/app-lookup" &&
        searchParams.size === 2 &&
        searchParams.get("client_id") === env.PLAY_CLIENT_ID &&
        searchParams.get("redirect_uri") === play
    )
        return forward();
    // Enter checks identity and invitations. Keep browser cookies, device
    // polling and public reads in separate groups.
    switch (route) {
        case "GET /api/quests/catalog":
        case "GET /api/quests/standings":
            return forward();
        case "GET /api/device/info":
        case "GET /api/auth/get-session":
        case "GET /api/auth/list-accounts":
        case "GET /api/account/media":
            if (request.headers.get("Sec-Fetch-Site") === "same-origin")
                return forward();
            return;
        case "POST /api/device/approve":
        case "POST /api/device/deny":
        case "POST /api/session-token":
        case "POST /api/auth/sign-out":
            return sameOrigin && !search ? forward() : denied();
        case "POST /api/device/code":
        case "POST /api/device/token":
            if (origin || search || request.headers.has("Cookie"))
                return denied();
            return forward();
    }
    if (route === "POST /api/oauth/token") {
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
        return forward();
    }
    if (route === "POST /api/oauth/code") {
        if (!sameOrigin) return denied();
        const body = await request
            .clone()
            .json()
            .catch(() => null);
        if (body?.clientId !== env.PLAY_CLIENT_ID || body?.redirectUri !== play)
            return denied();
        return forward();
    }
    if (pathname.startsWith("/api/stripe/") && sandbox(env)) {
        // Never expose the internal automatic top-up trigger.
        if (read) return forward();
        if (!sameOrigin || !request.headers.has("Cookie")) return denied();
        if (
            route === "POST /api/stripe/billing/portal" ||
            route === "PATCH /api/stripe/auto-top-up" ||
            /^POST \/api\/stripe\/checkout\/[\w-]+\/session$/.test(route)
        )
            return forward();
        return denied();
    }
    if (route === "POST /api/webhooks/stripe" && sandbox(env)) return forward();
    if (
        sameOrigin &&
        !search &&
        (/^POST \/api\/account\/media\/[a-f0-9]{64}\/(remove|extend)$/.test(
            route,
        ) ||
            (request.method === "DELETE" && image))
    )
        return forward();
    if (read && (enterPages.includes(pathname) || consent(url, env))) {
        const asset = await env.DASHBOARD.fetch(request);
        const response = new Response(asset.body, asset);
        for (const [name, value] of Object.entries(headers))
            response.headers.set(name, value);
        response.headers.set(
            "Content-Security-Policy",
            `default-src 'self'; connect-src 'self' https://api.stripe.com https://checkout.stripe.com ${env.GEN_BASE_URL} https://raw.githubusercontent.com/pollinations/pollinations/refs/heads/news/operations/social/news/data/index.json; script-src 'self' https://js.stripe.com; frame-src https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com; style-src 'self' 'unsafe-inline'; img-src 'self' https://media.pollinations.dev https://pollinations.dev data: https://lh3.googleusercontent.com https://avatars.githubusercontent.com https://logos.composio.dev/api/; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://checkout.stripe.com`,
        );
        return response;
    }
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
            const response = await forward();
            if (response.status < 400) return response;
            // A failed browser callback must never render an API error body.
            await response.body?.cancel();
            return new Response(null, {
                status: 303,
                headers: { ...headers, Location: "/error" },
            });
        }
        return;
    }
    const link = route === "POST /api/auth/link-social";
    const unlink = route === "POST /api/auth/unlink-account";
    if (!link && !unlink && route !== "POST /api/auth/sign-in/social") return;
    if (search || !sameOrigin) return denied();
    if (
        (link || unlink) &&
        (!request.headers.has("Cookie") ||
            !/^application\/json(?:;|$)/i.test(
                request.headers.get("Content-Type") ?? "",
            ))
    )
        return denied();

    // Rebuild Better Auth's input. Never forward caller-supplied tokens, scopes or redirect options.
    const input = await request.json().catch(() => null);
    if (unlink) {
        if (typeof input?.accountId !== "string" || !input.accountId)
            return denied();
        const removal = new Request(request, {
            body: JSON.stringify({ accountId: input.accountId }),
        });
        removal.headers.set("Content-Type", "application/json");
        return worker.fetch(removal, env, ctx);
    }
    if (input?.provider !== "google" && input?.provider !== "github")
        return denied();
    // Only return to a known dashboard page on this Enter origin.
    const callbackURL = link
        ? `${env.BETTER_AUTH_URL}/account`
        : dashboardTarget(URL.parse(input.callbackURL), env);
    const social = new Request(request, {
        body: JSON.stringify({
            provider: input.provider,
            callbackURL,
            // Connect names the provider on its error page.
            ...(link && {
                errorCallbackURL: `${env.BETTER_AUTH_URL}/error?provider=${input.provider}`,
            }),
        }),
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
    // Enter checks identity and permissions on /account. Media needs
    // the browser session above. Keep deployments and uploads closed.
    if (!/^\/account\/(?!media(?:\/|$))[\w-]+(?:\/[\w-]+)*$/.test(path))
        return false;
    return (
        method === "GET" ||
        (["POST", "PATCH", "DELETE"].includes(method) &&
            /^\/account\/(keys|quests|integrations)(?:\/|$)/.test(path))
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

// Gen owns the JSON API. File uploads, edits and reference images stay closed.
function generationRoute({ pathname, search, searchParams }, method, request) {
    if (
        method === "GET" &&
        /^\/(image|text|audio|video)\/[^/]+$/.test(pathname)
    )
        return ![...searchParams.keys()].some((k) =>
            /^(image$|reference_)/i.test(k),
        );
    if (search || !pathname.startsWith("/v1/")) return false;
    if (method === "GET") return pathname.startsWith("/v1/jobs/");
    if (method !== "POST" || pathname.startsWith("/v1/images/edits"))
        return false;
    const type = request.headers.get("Content-Type") ?? "";
    return (
        request.method === "OPTIONS" ||
        /^application\/json(?:;|$)/i.test(type) ||
        // Throwaway staging test only: never merge this line.
        (pathname === "/v1/audio/voice-changer" &&
            /^multipart\/form-data;/i.test(type))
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
        const headers = { "X-Robots-Tag": "noindex, nofollow" };
        const publicRead =
            request.method === "GET" &&
            !request.headers.has("Authorization") &&
            noCookie;
        const denied = () => new Response(null, { status: 403, headers });
        // Throwaway staging test only: lets ElevenLabs fetch a request's
        // temporary input by its unguessable 256-bit name. Never merge this.
        if (
            gen &&
            noCookie &&
            !search &&
            /^(GET|HEAD)$/.test(request.method) &&
            /^\/i_[a-f0-9]{64}$/.test(pathname)
        )
            return (
                (await env.MEDIA.get(
                    pathname.slice(1),
                    request.headers.get("Range") ?? undefined,
                    request.method,
                )) ?? new Response(null, { status: 404, headers })
            );
        const canGenerate =
            gen &&
            env.PREVIEW_GENERATION === "on" &&
            noCookie &&
            (!origin || browser) &&
            (preflight ? browser : bearer);
        // A URL or an alternate key header must never select a different
        // credential from the one checked by Enter.
        if (request.headers.has("X-API-Key")) return denied();
        if ([...searchParams.keys()].some((k) => /^(key|api_key)$/i.test(k)))
            return publicRead
                ? new Response(null, { status: 404, headers })
                : denied();
        // The catalog owns its filters. Browsers and MCP clients use the same routes.
        const session = authorization.startsWith("Bearer sess_");
        if (
            gen &&
            noCookie &&
            method === "GET" &&
            /^\/(?:(?:v1|text|image|audio|video|embeddings|3d)\/)?models$/.test(
                pathname,
            ) &&
            (publicRead ||
                (!origin && bearer) ||
                (browser && (preflight || bearer || session)))
        ) {
            return noIndex(await worker.fetch(request, env, ctx));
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
                const catalog = await response.json();
                const data = catalog.data.filter(({ id }) =>
                    mcpIds.includes(id),
                );
                return Response.json(
                    { data },
                    {
                        headers: {
                            ...headers,
                            "Access-Control-Allow-Origin": "*",
                        },
                    },
                );
            }
            if (
                canGenerate &&
                method === "POST" &&
                mcpIds.some((id) => pathname === `/mcp/${id}`)
            )
                return worker.fetch(request, env, ctx);
            if (
                ((origin === env.BETTER_AUTH_URL && (preflight || session)) ||
                    (!origin && bearer)) &&
                sandboxRoute(pathname, method)
            )
                return worker.fetch(request, env, ctx);
        }

        // Public caches can answer before generationAccess. Check the key
        // once through Enter before forwarding even a potential cache hit.
        if (canGenerate && generationRoute(url, method, request)) {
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
        if (
            noCookie &&
            (gen || pathname.startsWith("/api/")) &&
            (!search || method === "GET") &&
            accountRoute(path, method, origin, env.BETTER_AUTH_URL)
        )
            return worker.fetch(request, env, ctx);
        if (!publicRead) return denied();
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
        return noIndex(await worker.fetch(request, env, ctx));
    },
};

function noIndex(response) {
    const result = new Response(response.body, response);
    result.headers.set("X-Robots-Tag", "noindex, nofollow");
    return result;
}
