import assert from "node:assert/strict";
import { once } from "node:events";
import { get } from "node:https";
import { STAGING_WORKERS } from "../../../shared/public-urls.ts";
import { enterPages } from "./staging-pages.mjs";

// Never follow redirects automatically or forward cookies between accounts.
async function check(url, status = 200, options = {}) {
    const response = await fetch(url, {
        ...options,
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, status, url);
    if (status === 200)
        assert.match(response.headers.get("x-robots-tag") ?? "", /noindex/);
    console.log(response.status, url);
    return response;
}

const { enter, gen, media } = STAGING_WORKERS;
const gate = "https://pollinations.dev/auth/enter";
for (const path of enterPages) {
    const signedOut = await check(enter + path, 302);
    assert.equal(
        signedOut.headers.get("location"),
        `${gate}?next=${path.slice(1)}`,
    );
    assert.match(signedOut.headers.get("cache-control") ?? "", /no-store/);
}
const login = `${enter}/api/auth/sign-in/social`;
await check(login, 403, { method: "POST", headers: { Origin: gen } });
await check(login, 403, { method: "POST", headers: { Origin: "null" } });
await check(`${enter}/api/auth/get-session`, 404);
if (process.argv.includes("--login")) {
    const site = new URL(gate).origin;
    const navigation = { Accept: "text/html", "Sec-Fetch-Dest": "document" };
    const silent = await check(`${gate}?next=keys`, 302, {
        headers: navigation,
    });
    const targetUrl = new URL(silent.headers.get("location"));
    assert.equal(targetUrl.origin, "https://enter.pollinations.ai");
    assert.equal(targetUrl.pathname, "/api/auth/oauth2/authorize");
    assert.equal(targetUrl.searchParams.get("prompt"), "none");
    assert.equal(
        targetUrl.searchParams.get("redirect_uri"),
        `${site}/auth/callback`,
    );
    assert.equal(targetUrl.searchParams.get("code_challenge_method"), "S256");
    await check(`${gate}?next=keys&auth_error=login_required`, 200, {
        headers: navigation,
    });
    for (const origin of [site, enter, gen, "null"]) {
        const allowed = origin === site || origin === enter;
        const post = { method: "POST", headers: { Origin: origin } };
        const logout = await check(
            `${enter}/auth/logout`,
            allowed ? 200 : 403,
            post,
        );
        if (allowed) {
            assert.ok(
                logout.headers
                    .getSetCookie()
                    .some(
                        (cookie) =>
                            cookie.includes("session_token=;") &&
                            cookie.includes("Max-Age=0"),
                    ),
            );
            assert.ok(
                (await logout.text()).includes(`action="${site}/auth/logout"`),
            );
        } else {
            assert.ok(!logout.headers.has("set-cookie"));
        }
        const team = await check(
            `${site}/auth/logout`,
            allowed ? 303 : 403,
            post,
        );
        assert.equal(team.headers.has("set-cookie"), allowed);
        if (allowed) {
            const marker = team.headers
                .getSetCookie()
                .find((c) => c.startsWith("__Host-staging_signed_out="));
            assert.ok(marker);
            await check(site, 200, {
                headers: { ...navigation, Cookie: marker.split(";")[0] },
            });
        }
    }
    for (const [next, path] of [
        ["/keys", "/keys"],
        ["/activity", "/activity"],
        ["/api/auth/sign-out", "/account"],
        ["//example.org", "/account"],
    ]) {
        const reload = await check(
            `${enter}/sign-in?next=${encodeURIComponent(next)}`,
            302,
        );
        assert.equal(reload.headers.get("location"), enter + path);
    }
    assert.match(
        await (await check(gate)).text(),
        /Sign in to the staging site/,
    );
    const refusal = await check(
        `${enter}/error?error=staging_is_invite-only&next=discard`,
        302,
    );
    assert.equal(refusal.headers.get("location"), `${gate}?next=error`);
    for (const provider of ["github", "google"]) {
        const interrupted = await check(
            `${enter}/api/auth/callback/${provider}`,
            302,
        );
        assert.equal(
            new URL(interrupted.headers.get("location"), enter).pathname,
            "/error",
        );
        await check(login, 403, {
            method: "POST",
            headers: { Origin: enter, "Content-Type": "application/json" },
            body: JSON.stringify({ provider }),
        });
    }
    await check(gate, 401, { method: "POST", headers: { Origin: enter } });
    await check(`${enter}/api/session-token`, 403, {
        method: "POST",
        headers: { Origin: enter },
    });
    for (const path of ["/api/auth/get-session", "/api/account/media"]) {
        await check(enter + path, 403, {
            headers: { "Sec-Fetch-Site": "same-origin" },
        });
    }
    await check(`${gen}/account/keys`, 401);
    const preflight = await check(`${gen}/account/keys`, 204, {
        method: "OPTIONS",
        headers: {
            Origin: enter,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    });
    assert.match(
        preflight.headers.get("access-control-allow-headers") ?? "",
        /authorization/i,
    );
    await check(`${gen}/account/keys`, 403, {
        method: "POST",
        headers: { Origin: "https://example.org" },
    });
}
const site = await check("https://pollinations.dev/");
assert.match(await site.text(), /Sign in to the staging site/);
await check("https://pollinations.dev/auth/session", 401);
await check("https://pollinations.dev/assets/private.js", 404);
const issuer = await check(`${enter}/.well-known/oauth-authorization-server`);
assert.equal((await issuer.json()).service_documentation, `${gen}/docs`);
const resource = await check(`${gen}/.well-known/oauth-protected-resource`);
assert.deepEqual((await resource.json()).authorization_servers, [enter]);
const docs = await check(`${gen}/docs`, 302);
assert.equal(docs.headers.get("location"), `${gen}/docs/llm.txt`);
await check(`${gen}/docs/llm.txt`);
const models = await check(`${gen}/v1/models`);
assert.ok((await models.json()).data.length > 0);

const lookup = await check(`${enter}/api/app-lookup?client_id=pk_example`);
assert.deepEqual(await lookup.json(), { found: false });
const status = await check(`${enter}/api/status-notice`);
assert.ok("notice" in (await status.json()));
await check(`${enter}/api/account/balance`, 401);
await check(`${gen}/account/balance`, 401);
await check(`${enter}/api/app-lookup?client_id=pk_other`, 404);
await check(`${gen}/models`, 403, { headers: { Authorization: "test" } });
for (const path of [
    "/api/auth/callback/discord",
    "/api/account/media",
    "/api/admin",
    "/api/quests/catalog",
    "/api/x402/keys",
    "/api/stripe/products",
]) {
    await check(enter + path, 404);
}
for (const path of [
    "/api/auth/sign-in/email",
    "/api/auth/link-social",
    "/api/auth/delete-user",
    "/api/stripe/checkout/test/session",
]) {
    await check(enter + path, 403, {
        method: "POST",
        headers: { Origin: enter },
    });
}
for (const path of [
    "/v1/embeddings",
    "/v1/audio/speech",
    "/mcp",
    "/sandboxes",
]) {
    await check(gen + path, 403, { method: "POST" });
}

for (const path of ["/v1/chat/completions", "/v1/images/generations"]) {
    await check(gen + path, 404);
    for (const headers of [
        {},
        { Authorization: "Bearer pk_invalid" },
        { Authorization: "Bearer sess_invalid" },
        { "X-API-Key": "sk_invalid" },
    ]) {
        await check(gen + path, 403, { method: "POST", headers });
    }
    const options = {
        method: "POST",
        headers: { Authorization: "Bearer sk_invalid" },
    };
    await check(
        gen + path,
        process.argv.includes("--generation") ? 401 : 403,
        options,
    );
    await check(`${gen + path}?key=invalid`, 403, options);
    await check(gen + path, 403, {
        ...options,
        headers: { ...options.headers, Cookie: "test=1" },
    });
}
const id = "a".repeat(64);
const image = await check(`${media}/${id}`, 302);
const target = `https://pollinations.dev/media/${id}`;
assert.equal(image.headers.get("location"), target);
assert.match(image.headers.get("x-robots-tag") ?? "", /noindex/);
await check(target, 404);
await check(`${media}/upload`, 404, { method: "POST" });
await check(`${media}/auth/login`, 404);

// This also contacts production Enter. Stop at Google's redirect, before sign-in.
if (process.argv.includes("--team-login")) {
    const site = new URL(gate).origin;
    const start = await check(`${site}/auth/login`, 302);
    const target = new URL(start.headers.get("location"));
    const issuer = "https://enter.pollinations.ai";
    assert.equal(
        target.origin + target.pathname,
        `${issuer}/api/auth/oauth2/authorize`,
    );
    assert.equal(
        target.searchParams.get("redirect_uri"),
        `${site}/auth/callback`,
    );
    assert.equal(target.searchParams.get("prompt"), "select_account");

    // Node fetch sends Sec-Fetch-Mode: cors. Better Auth handles navigations differently.
    const request = get(`${issuer}/api/auth/oauth2/authorize${target.search}`, {
        headers: {
            Accept: "text/html",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "document",
        },
        signal: AbortSignal.timeout(15000),
    });
    const [response] = await once(request, "response");
    response.resume();
    assert.equal(response.statusCode, 302);
    const next = new URL(response.headers.location, issuer);
    assert.equal(
        next.origin,
        "https://accounts.google.com",
        "Expected Google's chooser immediately after Continue with Google",
    );
    assert.equal(next.searchParams.get("prompt"), "select_account");
    assert.equal(
        next.searchParams.get("redirect_uri"),
        `${issuer}/api/auth/callback/google`,
    );
    console.log("Verified direct redirect to Google's account chooser");
}
