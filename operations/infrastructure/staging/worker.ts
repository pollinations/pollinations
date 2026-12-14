import {
    AuthUnavailableError,
    createPollinationsAuth,
    type PollinationsAuthConfig,
} from "@pollinations/auth/server";
import { STAGING_GATE } from "../../../enter.pollinations.ai/src/staging-client";
import mark from "../../../packages/ui/src/brand/mark.svg";

const errors = {
    team_required:
        "This account doesn't have staging access. Try your team account.",
    cancelled: "Sign-in cancelled. You can try again.",
    invalid_state: "This sign-in link has expired. Please try again.",
    unavailable: "Sign-in is temporarily unavailable. Please try again.",
};

function page(signedIn: boolean, error: string | null) {
    const message =
        error && Object.hasOwn(errors, error)
            ? errors[error as keyof typeof errors]
            : "Use your Pollinations team account to continue.";
    return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Staging · Pollinations</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100svh;display:grid;place-items:center;padding:20px;background:#f4f6ef;color:#19291c;font:16px/1.5 system-ui,sans-serif}
main{width:min(100%,26rem);padding:clamp(24px,6vw,42px);border:1px solid #dfe5da;border-radius:26px;background:#fff;box-shadow:0 12px 40px #1a33150a}
header{display:flex;align-items:center;gap:8px;font-weight:650;letter-spacing:-.03em}
svg{width:30px}
small{margin-left:auto;background:#e8f4cf;border-radius:18px;padding:4px 12px;font-weight:500;letter-spacing:0}
h1{font:500 2.45rem/1.1 Georgia,serif;letter-spacing:-.045em;margin:40px 0 12px}
p{margin:0 0 28px;color:#51604f}
a,button{display:block;width:100%;text-align:center;text-decoration:none;background:#203523;color:white;border:0;border-radius:99px;padding:13px;font:inherit;font-weight:600;cursor:pointer}
a:hover,button:hover{background:#355538}
:focus-visible{outline:3px solid #538528;outline-offset:4px}
</style></head>
<body><main><header>${mark}Pollinations<small>Staging</small></header>
${
    signedIn
        ? `<h1>Welcome to staging</h1><p>You're signed in. Your test account is separate from your team login.</p>
<form action="/auth/logout" method="post"><button>Sign out</button></form>`
        : `<h1>Team sign-in</h1><p>${message}</p>
<a href="/auth/login">Continue with Pollinations</a>`
}
</main></body></html>`;
}

export async function stagingRequest(
    request: Request,
    config: Pick<PollinationsAuthConfig, "sessionSecret" | "baseUrl" | "fetch">,
) {
    const url = new URL(request.url);
    const headers = new Headers({
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    if (url.origin !== STAGING_GATE.origin)
        return new Response(null, { status: 404, headers });
    if (url.pathname === "/robots.txt")
        return new Response("User-agent: *\nDisallow: /\n", { headers });
    if (!config.sessionSecret || config.sessionSecret.length < 32)
        return new Response(null, { status: 503, headers });

    const auth = createPollinationsAuth({
        ...config,
        clientId: STAGING_GATE.clientId,
        allowTeam: true,
    });
    const response = await auth.handle(request);
    if (response) {
        for (const [name, value] of headers) response.headers.set(name, value);
        if (url.pathname === "/auth/logout" && response.status === 204) {
            response.headers.set("Location", "/");
            return new Response(null, {
                status: 303,
                headers: response.headers,
            });
        }
        return response;
    }

    if (url.pathname !== "/" || request.method !== "GET")
        return new Response(null, { status: 404, headers });
    try {
        const user = await auth.getUser(request, (cookie) =>
            headers.append("Set-Cookie", cookie),
        );
        headers.set("Content-Type", "text/html; charset=utf-8");
        return new Response(page(!!user, url.searchParams.get("auth_error")), {
            headers,
        });
    } catch (error) {
        if (error instanceof AuthUnavailableError)
            return new Response(error.message, { status: 503, headers });
        throw error;
    }
}

export default {
    fetch(request: Request, env: { POLLINATIONS_AUTH_SESSION_SECRET: string }) {
        return stagingRequest(request, {
            sessionSecret: env.POLLINATIONS_AUTH_SESSION_SECRET,
        });
    },
};
