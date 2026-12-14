import assert from "node:assert/strict";
import { STAGING_WORKERS } from "../../../shared/public-urls.ts";

// Explicit opt-in live checks. Never follow redirects to a different account.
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
const page = await check(enter);
const login = `${enter}/api/auth/sign-in/social`;
await check(login, 403, { method: "POST", headers: { Origin: gen } });
await check(login, 403, { method: "POST", headers: { Origin: "null" } });
await check(`${enter}/api/auth/get-session`, 404);
if (process.argv.includes("--login")) {
    assert.equal(page.headers.get("referrer-policy"), "same-origin");
    assert.match(
        page.headers.get("content-security-policy") ?? "",
        /(?:^|; )form-action 'self' https:\/\/accounts\.google\.com(?:;|$)/,
    );
    assert.match(await page.text(), /Continue with Google/);
    const start = await check(login, 303, {
        method: "POST",
        headers: { Origin: enter },
    });
    const target = new URL(start.headers.get("location"));
    assert.ok(target.origin === "https://accounts.google.com");
    assert.ok(
        target.searchParams.get("redirect_uri") ===
            `${enter}/api/auth/callback/google`,
    );
    assert.ok(start.headers.has("set-cookie"));
    for (const path of ["/account", "/keys"]) {
        const signedOut = await check(enter + path);
        assert.match(await signedOut.text(), /Continue with Google/);
        assert.match(signedOut.headers.get("cache-control") ?? "", /no-store/);
    }
    await check(`${enter}/api/session-token`, 403, {
        method: "POST",
        headers: { Origin: gen },
    });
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
assert.match(await site.text(), /Sign in to Staging/);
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
    "/api/auth/callback/github",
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
