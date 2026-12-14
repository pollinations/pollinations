import {
    AuthUnavailableError,
    createPollinationsAuth,
    type PollinationsAuthConfig,
} from "@pollinations/auth/server";
import {
    parse,
    parseSigned,
    serialize,
    serializeSigned,
} from "hono/utils/cookie";
import { STAGING_GATE } from "../../../enter.pollinations.ai/src/staging-client";
import { STAGING_WORKERS } from "../../../shared/public-urls";
import { enterPages } from "../deployment/staging-pages.mjs";

// Only this short-lived proof crosses hosts. Both Better Auth sessions stay host-only.
const passName = "__Secure-staging_enter";
const passOptions = {
    domain: new URL(STAGING_GATE.origin).hostname,
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
} as const;

// An explicit logout must survive reloads even while production stays signed in.
const signedOut = "__Host-staging_signed_out";
const logoutOptions = {
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
} as const;

const imageId = /^[a-f0-9]{64}$/;
type Service = { fetch(request: Request): Promise<Response> };

function loginPage(headers: Headers, status = 200) {
    headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(
        `<!doctype html>
<html lang="en" class="polli-ui-root"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to the staging site · Pollinations</title>
<link rel="stylesheet" href="/_gate/login.css">
<script type="module" src="/_gate/login.js"></script>
</head><body class="bg-brand-accent"><div id="root"${status === 503 ? " data-unavailable" : ""}></div>
<noscript><a href="/auth/login">Sign in with Pollinations</a></noscript>
</body></html>`,
        { status, headers },
    );
}

export async function stagingRequest(
    request: Request,
    config: Pick<PollinationsAuthConfig, "sessionSecret" | "baseUrl" | "fetch">,
    website: Service,
    media: Service,
) {
    const url = new URL(request.url);
    const headers = new Headers({
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    // Keep the team session host-only. A redirect never grants access to Media.
    if (url.origin === STAGING_WORKERS.media) {
        const id = url.pathname.slice(1);
        if (
            (request.method !== "GET" && request.method !== "HEAD") ||
            !imageId.test(id)
        )
            return new Response(null, { status: 404, headers });
        headers.set("Location", `${STAGING_GATE.origin}/media/${id}`);
        return new Response(null, { status: 302, headers });
    }
    if (url.origin !== STAGING_GATE.origin)
        return new Response(null, { status: 404, headers });
    // Allow crawling so search engines see X-Robots-Tag: noindex.
    // Disallow would hide it and let linked URLs be indexed without content.
    if (url.pathname === "/robots.txt")
        return new Response("User-agent: *\nAllow: /\n", { headers });
    if (!config.sessionSecret || config.sessionSecret.length < 32)
        return new Response(null, { status: 503, headers });

    const passKey = `staging-enter:v1:${config.sessionSecret}`;
    if (url.pathname === "/auth/enter/check") {
        const cookies = await parseSigned(
            request.headers.get("Cookie") ?? "",
            passKey,
            passName,
        );
        return new Response(null, {
            status: Number(cookies[passName]) > Date.now() ? 204 : 403,
            headers,
        });
    }

    const auth = createPollinationsAuth({
        ...config,
        clientId: STAGING_GATE.clientId,
        allowTeam: true,
        prompt: "select_account",
        additionalLogoutOrigin: STAGING_WORKERS.enter,
    });
    const response = await auth.handle(request);
    if (response) {
        for (const [name, value] of headers) response.headers.set(name, value);
        if (url.pathname === "/auth/logout" && response.status === 204) {
            response.headers.append(
                "Set-Cookie",
                serialize(passName, "", { ...passOptions, maxAge: 0 }),
            );
            response.headers.append(
                "Set-Cookie",
                serialize(signedOut, "1", logoutOptions),
            );
            response.headers.set("Location", "/");
            return new Response(null, {
                status: 303,
                headers: response.headers,
            });
        }
        return response;
    }

    const optedOut =
        parse(request.headers.get("Cookie") ?? "", signedOut)[signedOut] ===
        "1";
    const enter = url.pathname === "/auth/enter";
    const renew = enter && request.method === "POST";
    if (renew) {
        if (request.headers.get("Origin") !== STAGING_WORKERS.enter)
            return new Response(null, { status: 403, headers });
        headers.set("Access-Control-Allow-Origin", STAGING_WORKERS.enter);
        headers.set("Access-Control-Allow-Credentials", "true");
        headers.set("Vary", "Origin");
    } else if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, { status: 404, headers });
    try {
        const access = await auth.getAccess(request, (cookie) =>
            headers.append("Set-Cookie", cookie),
        );
        if (!access) {
            if (renew) return new Response(null, { status: 401, headers });
            if (
                !enter &&
                url.pathname !== "/" &&
                !request.headers.get("Accept")?.includes("text/html")
            )
                return new Response(null, { status: 404, headers });
            // A top-level page visit may check Enter once. Never send an asset,
            // API request or a sign-in error through the login flow.
            if (
                request.method === "GET" &&
                request.headers.get("Sec-Fetch-Dest") === "document" &&
                (enter || !url.pathname.startsWith("/auth/")) &&
                !url.pathname.startsWith("/api/") &&
                !url.searchParams.has("auth_error") &&
                !optedOut
            ) {
                const login = await auth.startLogin(request, true);
                for (const [name, value] of headers)
                    login.headers.set(name, value);
                return login;
            }
            return loginPage(headers);
        }

        if (optedOut)
            headers.append(
                "Set-Cookie",
                serialize(signedOut, "", { ...logoutOptions, maxAge: 0 }),
            );
        if (enter) {
            headers.append(
                "Set-Cookie",
                await serializeSigned(
                    passName,
                    String(access.validUntil * 1000),
                    passKey,
                    {
                        ...passOptions,
                        maxAge:
                            access.validUntil - Math.floor(Date.now() / 1000),
                    },
                ),
            );
            if (renew) return new Response(null, { status: 204, headers });
            const page = url.searchParams.get("next");
            const path =
                page !== null && enterPages.includes(`/${page}`)
                    ? page
                    : "account";
            headers.set("Location", `${STAGING_WORKERS.enter}/${path}`);
            return new Response(null, { status: 302, headers });
        }

        // Serve only generated images. Never forward a team cookie to Media or
        // serve arbitrary uploads and active document types on the login origin.
        if (url.pathname.startsWith("/media/")) {
            const id = url.pathname.slice("/media/".length);
            if (!imageId.test(id))
                return new Response(null, { status: 404, headers });
            const file = await media.fetch(
                new Request(new URL(`/${id}`, url), { method: request.method }),
            );
            const type = file.headers.get("content-type")?.split(";")[0];
            if (
                !file.ok ||
                !type ||
                !/^image\/(jpeg|png|webp|gif|avif)$/.test(type)
            ) {
                await file.body?.cancel();
                return new Response(null, { status: 404, headers });
            }
            headers.set("Content-Type", type);
            headers.set(
                "Content-Security-Policy",
                "default-src 'none'; sandbox",
            );
            headers.set("X-Content-Type-Options", "nosniff");
            return new Response(file.body, { headers });
        }

        // Only the gate receives the team session. The site serves static files.
        const asset = await website.fetch(
            new Request(url, { method: request.method }),
        );
        const page = new Response(asset.body, asset);
        // Preserve the site's strict-origin-when-cross-origin policy so Enter
        // can validate the Origin of the cross-host logout form.
        headers.delete("Referrer-Policy");
        headers.delete("Content-Security-Policy");
        for (const [name, value] of headers) page.headers.set(name, value);
        page.headers.delete("Access-Control-Allow-Origin");
        return page;
    } catch (error) {
        if (error instanceof AuthUnavailableError) {
            if (!renew && request.headers.get("Accept")?.includes("text/html"))
                return loginPage(headers, 503);
            return new Response(error.message, { status: 503, headers });
        }
        throw error;
    }
}

export default {
    fetch(
        request: Request,
        env: {
            POLLINATIONS_AUTH_SESSION_SECRET: string;
            WEBSITE: Service;
            MEDIA: Service;
        },
    ) {
        return stagingRequest(
            request,
            {
                sessionSecret: env.POLLINATIONS_AUTH_SESSION_SECRET,
            },
            env.WEBSITE,
            env.MEDIA,
        );
    },
};
