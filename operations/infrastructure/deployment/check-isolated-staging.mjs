import assert from "node:assert/strict";
import {
    STAGING_PLAY_CLIENT_ID,
    STAGING_WORKERS,
} from "../../../shared/public-urls.ts";
import { enterPages } from "./staging-pages.mjs";

// Never follow redirects automatically or forward cookies between accounts.
async function check(url, status = 200, options = {}) {
    const response = await fetch(url, {
        ...options,
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
    });
    const path = new URL(url).pathname;
    assert.equal(response.status, status, path);
    if (status === 200 && !options.method && !options.headers)
        assert.match(response.headers.get("x-robots-tag") ?? "", /noindex/);
    console.log(response.status, path);
    return response;
}

const { enter, gen, media } = STAGING_WORKERS;
const generation = process.argv.includes("--generation");
const checkGeneration = !process.argv.includes("--skip-generation");
if (process.argv.includes("--mcp")) {
    const { mcpIds } = await import("./staging-workers.mjs");
    const { data } = await (await check(`${gen}/mcp`)).json();
    assert.deepEqual(
        data.map((server) => server.id).sort(),
        [...mcpIds].sort(),
    );
    for (const server of data)
        assert.equal(server.url, `${gen}/mcp/${server.id}`);
    const url = `${gen}/mcp/calculators`;
    const headers = { Authorization: "Bearer sk_invalid" };
    const post = { method: "POST", headers };
    if (checkGeneration) await check(url, generation ? 401 : 403, post);
    await check(url, 403, { method: "POST" });
    await check(url, 403, {
        ...post,
        headers: { ...headers, Cookie: "test=1" },
    });
    await check(`${url}?key=invalid`, 403, post);
    await check(`${gen}/mcp/computer`, 403, post);
}
for (const path of enterPages) {
    // Enter's static redirects send legal pages to the canonical policies.
    if (["/privacy", "/terms", "/refunds"].includes(path)) {
        const response = await check(enter + path, 301);
        assert.equal(
            response.headers.get("location"),
            `https://pollinations.ai${path}`,
        );
        continue;
    }
    const page = await check(enter + path);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page.headers.get("cache-control") ?? "", /no-store/);
    if (path === "/account")
        assert.match(
            page.headers.get("content-security-policy") ?? "",
            /(?:^|;)\s*img-src\b[^;]*\shttps:\/\/logos\.composio\.dev\/api\/(?=[\s;]|$)/,
            "Connected apps must be able to load Composio logos",
        );
}
const login = `${enter}/api/auth/sign-in/social`;
await check(login, 403, { method: "POST", headers: { Origin: gen } });
await check(login, 403, { method: "POST", headers: { Origin: "null" } });
await check(`${enter}/api/auth/get-session`, 404);
if (process.argv.includes("--login")) {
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
    await check(`${enter}/error?error=staging_is_invite-only`);
    for (const provider of ["github", "google"]) {
        const interrupted = await check(
            `${enter}/api/auth/callback/${provider}`,
            302,
        );
        assert.equal(
            new URL(interrupted.headers.get("location"), enter).pathname,
            "/error",
        );
        const response = await check(login, 200, {
            method: "POST",
            headers: { Origin: enter, "Content-Type": "application/json" },
            body: JSON.stringify({ provider }),
        });
        const redirect = new URL((await response.json()).url);
        assert.equal(redirect.searchParams.get("prompt"), "select_account");
        assert.equal(
            redirect.origin,
            provider === "google"
                ? "https://accounts.google.com"
                : "https://github.com",
        );
        assert.equal(
            redirect.searchParams.get("redirect_uri"),
            `${enter}/api/auth/callback/${provider}`,
        );
    }
    await check(login, 403, {
        method: "POST",
        headers: { Origin: enter, "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "discord" }),
    });
    await check(`${enter}/api/session-token`, 401, {
        method: "POST",
        headers: { Origin: enter },
    });
    const browser = { headers: { "Sec-Fetch-Site": "same-origin" } };
    const session = await check(`${enter}/api/auth/get-session`, 200, browser);
    assert.equal(await session.json(), null);
    await check(`${enter}/api/account/media`, 401, browser);
    // The preview forwards only same-origin account changes for Enter sessions.
    for (const [path, body] of [
        ["link-social", { provider: "google" }],
        ["link-social", { provider: "github" }],
        ["unlink-account", { accountId: "unlinked" }],
    ]) {
        const url = `${enter}/api/auth/${path}`;
        const headers = {
            Origin: enter,
            "Content-Type": "application/json",
            Cookie: "test=1",
        };
        const request = { method: "POST", headers, body: JSON.stringify(body) };
        await check(url, 401, request);
        await check(url, 403, {
            ...request,
            headers: { ...headers, Origin: gen },
        });
        await check(`${url}?other=1`, 403, request);
    }
    await check(`${enter}/api/auth/link-social`, 403, {
        method: "POST",
        headers: {
            Origin: enter,
            "Content-Type": "application/json",
            Cookie: "test=1",
        },
        body: JSON.stringify({ provider: "discord" }),
    });
    await check(
        `${enter}/authorize?user_code=ABCDEFGH&scope=profile&redirect_url=`,
    );
    await check(
        enter +
            "/authorize?user_code=ABCDEFGH&redirect_uri=https://example.org",
        404,
    );
    await check(`${enter}/api/device/info?user_code=ABCDEFGH`, 404);
    for (const action of ["code", "token", "approve", "deny"]) {
        await check(`${enter}/api/device/${action}`, 403, {
            method: "POST",
            headers: { Origin: "https://example.org" },
        });
    }
    const machines = `${gen}/alpha/e2b/sandboxes`;
    await check(machines, 204, {
        method: "OPTIONS",
        headers: {
            Origin: enter,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    });
    await check(machines, 403, {
        method: "POST",
        headers: { Origin: "https://pollinations.dev" },
    });
    await check(`${machines}/example/ports/80`, 403, { method: "POST" });
    await check(`${machines}?key=invalid`, 403, { method: "POST" });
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
assert.match(await site.text(), /<div id="root"|<script type="module"/);
await check("https://pollinations.dev/auth/session", 404);
await check("https://pollinations.dev/auth/enter", 404);
await check("https://pollinations.dev/play");
const issuer = await check(`${enter}/.well-known/oauth-authorization-server`);
assert.equal((await issuer.json()).service_documentation, `${gen}/docs`);
const resource = await check(`${gen}/.well-known/oauth-protected-resource`);
assert.deepEqual((await resource.json()).authorization_servers, [enter]);
for (const path of [
    "/docs",
    "/docs/tag/quick-start",
    "/docs/tag/mcp-servers",
]) {
    const page = await check(gen + path);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    const html = await page.text();
    assert.match(html, /Scalar.createApiReference/);
    assert.doesNotMatch(html, /(?:gen|enter|media)\.pollinations\.ai/);
}
const schema = await check(`${gen}/docs/open-api/generate-schema`);
const spec = await schema.json();
assert.deepEqual(spec["x-schema-sources"], {
    gen: true,
    enter: true,
    media: true,
});
assert.equal(spec.servers[0].url, gen);
await check(`${gen}/docs/llm.txt`);
for (const section of ["api", "byop", "mcp", "media-storage"]) {
    const docs = await check(`${gen}/docs/llm.txt?section=${section}`);
    assert.doesNotMatch(
        await docs.text(),
        /(?:gen|enter|media)\.pollinations\.ai/,
    );
}
await check(`${enter}/api/stripe/products`);
await check(`${enter}/api/stripe/billing`, 401);
await check(`${enter}/api/webhooks/stripe`, 400, { method: "POST" });
await check(`${enter}/api/quests/catalog`);
const play = "https://pollinations.dev/play";
const pkce = new URLSearchParams({
    response_type: "code",
    redirect_uri: play,
    client_id: STAGING_PLAY_CLIENT_ID,
    scope: "profile usage",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    state: "check",
});
const lookupParams = new URLSearchParams({
    client_id: STAGING_PLAY_CLIENT_ID,
    redirect_uri: play,
});
const app = await check(`${enter}/api/app-lookup?${lookupParams}`);
const registration = await app.json();
assert.equal(registration.appName, "Pollinations Play");
assert.deepEqual(registration.redirectUris, [play]);
for (const client_id of ["", "pk_other"]) {
    const other = new URLSearchParams(pkce);
    other.set("client_id", client_id);
    await check(`${enter}/authorize?${other}`, 404);
}
const consent = await check(`${enter}/authorize?${pkce}`);
assert.match(consent.headers.get("content-type") ?? "", /text\/html/);
const routerQuery = new URLSearchParams(pkce);
routerQuery.set("scope", JSON.stringify(["profile", "usage"]));
routerQuery.set("redirect_url", play);
routerQuery.set("app_key", STAGING_PLAY_CLIENT_ID);
await check(`${enter}/authorize?${routerQuery}`);
for (const extra of [
    "&client_id=other",
    "&redirect_url=https://example.org",
    "&redirect_uri=https://example.org",
    "&app_key=other",
    "&user_code=123",
])
    await check(`${enter}/authorize?${pkce}${extra}`, 404);
await check(`${enter}/api/oauth/code`, 403, {
    method: "POST",
    headers: { Origin: enter, "Content-Type": "application/json" },
    body: JSON.stringify({ redirectUri: "https://example.org" }),
});
await check(`${enter}/api/oauth/token`, 403, {
    method: "POST",
    headers: { Origin: "https://example.org" },
});
for (const grant of [
    { client_id: "", grant_type: "authorization_code" },
    {
        client_id: STAGING_PLAY_CLIENT_ID,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
]) {
    await check(`${enter}/api/oauth/token`, 403, {
        method: "POST",
        headers: { Origin: new URL(play).origin },
        body: new URLSearchParams({ ...grant, redirect_uri: play }),
    });
}
const playHeaders = {
    Origin: "https://pollinations.dev",
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "authorization",
};
for (const url of [
    `${gen}/models`,
    `${gen}/image/test?model=flux`,
    `${gen}/audio/test`,
    `${gen}/video/test`,
    `${enter}/api/account/key`,
]) {
    const cors = await check(url, 204, {
        method: "OPTIONS",
        headers: playHeaders,
    });
    assert.ok(
        ["*", playHeaders.Origin].includes(
            cors.headers.get("access-control-allow-origin"),
        ),
    );
}
for (const path of [
    "/image/test?key=invalid",
    "/image/test?image=invalid",
    "/image/test?reference_images=invalid",
    "/video/test?image=invalid",
    "/video/test?reference_videos=invalid",
    "/audio/test?reference_audio=invalid",
    "/account/usage?key=invalid",
]) {
    await check(gen + path, 403, {
        headers: { Authorization: "Bearer sk_invalid" },
    });
}
await check(`${gen}/account/integrations`, 401);
await check(`${gen}/account/earnings?days=7`, 401);

// Enter's Models and Agents pages share this cross-origin catalog request.
const catalog = await check(`${gen}/models?reliability=all`, 200, {
    headers: { Origin: enter },
});
assert.ok(
    ["*", enter].includes(catalog.headers.get("access-control-allow-origin")),
);
assert.ok((await catalog.json()).some((model) => model.name || model.id));
// Exercise ordinary catalog and account filters without hard-coding
// a query-string allowlist in the staging router.
await check(`${gen}/models?community=false&reliability=all`, 200, {
    headers: { Origin: enter },
});
await check(`${gen}/models?api_key=invalid`, 404);
await check(`${gen}/models`, 403, { headers: { "X-API-Key": "sk_invalid" } });
await check(`${gen}/account/keys?limit=1`, 401);
await check(`${gen}/account/keys?api_key=invalid`, 404);
for (const path of ["/v1/images/edits", "/v1/audio/transcriptions"]) {
    await check(gen + path, 403, {
        method: "POST",
        headers: {
            Authorization: "Bearer sk_invalid",
            "Content-Type": "multipart/form-data",
        },
    });
}
// Throwaway staging test only: this route takes uploads, with an invited key.
if (checkGeneration)
    await check(`${gen}/v1/audio/voice-changer`, generation ? 401 : 403, {
        method: "POST",
        headers: {
            Authorization: "Bearer sk_invalid",
            "Content-Type": "multipart/form-data; boundary=x",
        },
    });
for (const path of [
    "/image/test",
    "/text/test",
    "/audio/test",
    "/video/test",
    "/v1/jobs/test/result",
]) {
    await check(`${gen}${path}`, 404);
    if (checkGeneration)
        await check(`${gen}${path}`, generation ? 401 : 403, {
            headers: { Authorization: "Bearer sk_invalid" },
        });
}
await check(`${gen}/models?reliability=all&key=invalid`, 404);
await check(`${enter}/api/auth/sign-out`, 403, {
    method: "POST",
    headers: { Origin: "https://example.org" },
});
await check(`${enter}/api/stripe/auto-top-up/trigger`, 403, {
    method: "POST",
    headers: { Origin: enter, Cookie: "test=1" },
});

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
    "/api/x402/keys",
]) {
    await check(enter + path, 404);
}
for (const path of [
    "/api/auth/sign-in/email",
    "/api/auth/link-social",
    "/api/auth/delete-user",
    "/api/stripe/checkout/test/session",
    "/api/stripe/auto-top-up/trigger",
    "/api/account/polli/harness-on",
]) {
    await check(enter + path, 403, {
        method: "POST",
        headers: { Origin: enter },
    });
}
for (const path of ["/v1/audio/speech", "/mcp", "/sandboxes"]) {
    await check(gen + path, 403, { method: "POST" });
}

for (const path of [
    "/v1/chat/completions",
    "/v1/images/generations",
    "/v1/responses",
    "/v1/embeddings",
]) {
    await check(gen + path, 404);
    for (const headers of [
        {},
        { Authorization: "Bearer pk_invalid" },
        { Authorization: "Bearer sess_invalid" },
        { "X-API-Key": "sk_invalid" },
        { Authorization: "Bearer sk_invalid", Origin: "https://example.org" },
    ]) {
        await check(gen + path, 403, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
        });
    }
    const options = {
        method: "POST",
        headers: {
            Authorization: "Bearer sk_invalid",
            "Content-Type": "application/json",
        },
    };
    if (checkGeneration)
        await check(gen + path, generation ? 401 : 403, options);
    await check(`${gen + path}?key=invalid`, 403, options);
    await check(gen + path, 403, {
        ...options,
        headers: { ...options.headers, Cookie: "test=1" },
    });
}
const id = "a".repeat(64);
const target = `${enter}/api/account/media/${id}`;
for (const link of [`${media}/${id}`, `https://pollinations.dev/media/${id}`]) {
    const image = await check(link, 302);
    assert.equal(image.headers.get("location"), target);
    assert.match(image.headers.get("x-robots-tag") ?? "", /noindex/);
}
await check(target, 404);
await check(`${media}/upload`, 404, { method: "POST" });
await check(`${media}/auth/login`, 404);
