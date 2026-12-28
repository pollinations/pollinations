import { env, SELF } from "cloudflare:test";
import * as schema from "@shared/db/better-auth.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, vi } from "vitest";
import {
    createApiKeyViaApi,
    expireKeyCreationCooldown,
    test,
} from "./fixtures.ts";

const BASE = "http://localhost:3000";

// RFC 7636 Appendix B test vector
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const REDIRECT_URI = "https://app.example/cb";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

async function s256(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier),
    );
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

/** Park an authorization code in KV the way POST /api/oauth/code does. */
async function putCode(
    code: string,
    overrides: Record<string, unknown> = {},
): Promise<void> {
    const stored = {
        key: "sk_test_access_token",
        clientId: "pk_test_client",
        redirectUri: REDIRECT_URI,
        scope: "profile",
        codeChallenge: await s256(VERIFIER),
        expiresIn: 604800,
        ...overrides,
    };
    await env.KV.put(`oauth-code:${code}`, JSON.stringify(stored), {
        expirationTtl: 600,
    });
}

function formPost(params: Record<string, string>): RequestInit {
    return {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
    };
}

function validTokenParams(code: string): Record<string, string> {
    return {
        grant_type: "authorization_code",
        code,
        client_id: "pk_test_client",
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
    };
}

describe("OAuth authorization server metadata", () => {
    test("GET /.well-known/oauth-authorization-server returns RFC 8414 metadata", async () => {
        const res = await SELF.fetch(
            `${BASE}/.well-known/oauth-authorization-server`,
        );
        expect(res.status).toBe(200);
        const meta = (await res.json()) as Record<string, unknown>;
        expect(meta.issuer).toBe(BASE);
        expect(meta.authorization_endpoint).toBe(`${BASE}/authorize`);
        expect(meta.token_endpoint).toBe(`${BASE}/api/oauth/token`);
        expect(meta.userinfo_endpoint).toBe(`${BASE}/api/oauth/userinfo`);
        expect(meta.device_authorization_endpoint).toBe(
            `${BASE}/api/device/code`,
        );
        expect(meta.scopes_supported).toEqual([
            "generate",
            "profile",
            "usage",
            "keys",
            "machines",
        ]);
        expect(meta.response_types_supported).toEqual(["code"]);
        expect(meta.grant_types_supported).toEqual([
            "authorization_code",
            DEVICE_GRANT,
        ]);
        expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
        expect(meta.token_endpoint_auth_methods_supported).toEqual(["none"]);
        expect(meta.client_id_metadata_document_supported).toBe(true);
        // localhost is not a known enter host, so docs point at production gen.
        expect(meta.service_documentation).toBe(
            "https://gen.pollinations.ai/docs",
        );
    });
});

describe("POST /api/oauth/token (authorization_code + PKCE)", () => {
    test("exchanges a valid code for the access token, single use", async () => {
        const code = crypto.randomUUID();
        await putCode(code);

        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(validTokenParams(code)),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const body = (await res.json()) as Record<string, unknown>;
        expect(body.access_token).toBe("sk_test_access_token");
        expect(body.token_type).toBe("bearer");
        expect(body.scope).toBe("profile");
        expect(body.expires_in).toBe(604800);

        // Replay: the code is burned on first use
        const replay = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(validTokenParams(code)),
        );
        expect(replay.status).toBe(400);
        const replayBody = (await replay.json()) as { error: string };
        expect(replayBody.error).toBe("invalid_grant");
    });

    // MCP clients send the server address as an RFC 8707 resource indicator.
    test("accepts a resource parameter", async () => {
        const code = crypto.randomUUID();
        await putCode(code);
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                ...validTokenParams(code),
                resource: "https://gen.pollinations.ai/mcp/pollinations",
            }),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { access_token: string };
        expect(body.access_token).toBe("sk_test_access_token");
    });

    test("accepts a JSON body as well as form encoding", async () => {
        const code = crypto.randomUUID();
        await putCode(code);
        const res = await SELF.fetch(`${BASE}/api/oauth/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(validTokenParams(code)),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { access_token: string };
        expect(body.access_token).toBe("sk_test_access_token");
    });

    test("omitting redirect_uri is rejected (RFC 6749 §4.1.3)", async () => {
        // The authorization request always carries a redirect_uri, so the
        // token request must repeat it — deliberately stricter than the
        // OAuth 2.1 draft's PKCE-only binding.
        const code = crypto.randomUUID();
        await putCode(code);
        const params = validTokenParams(code);
        delete params.redirect_uri;
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(params),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("invalid_request");
    });

    test("wrong code_verifier returns invalid_grant and burns the code", async () => {
        const code = crypto.randomUUID();
        await putCode(code);
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                ...validTokenParams(code),
                code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier",
            }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("invalid_grant");

        // The failed attempt consumed the code — the right verifier is too late
        const retry = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(validTokenParams(code)),
        );
        const retryBody = (await retry.json()) as { error: string };
        expect(retryBody.error).toBe("invalid_grant");
    });

    test("client_id mismatch returns invalid_grant", async () => {
        // Public clients don't authenticate at the token endpoint, so a code
        // issued to another client is a grant error (RFC 6749 §5.2), not
        // invalid_client.
        const code = crypto.randomUUID();
        await putCode(code);
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                ...validTokenParams(code),
                client_id: "pk_other_client",
            }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("invalid_grant");
    });

    test("redirect_uri mismatch returns invalid_grant", async () => {
        const code = crypto.randomUUID();
        await putCode(code);
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                ...validTokenParams(code),
                redirect_uri: "https://evil.example/cb",
            }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("invalid_grant");
    });

    test("unknown code returns invalid_grant", async () => {
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(validTokenParams("nonexistent-code")),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("invalid_grant");
    });

    test("unsupported grant_type is rejected", async () => {
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({ grant_type: "password", username: "a", password: "b" }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("unsupported_grant_type");
    });

    test("missing required params returns invalid_request", async () => {
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({ grant_type: "authorization_code", code: "abc" }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("invalid_request");
    });

    test("a JSON null body returns unsupported_grant_type, not 500", async () => {
        const res = await SELF.fetch(`${BASE}/api/oauth/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "null",
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("unsupported_grant_type");
    });

    test("device_code grant works through the standard token endpoint", async () => {
        const db = drizzle(env.DB, { schema });
        const deviceCode = crypto.randomUUID();
        await db.insert(schema.deviceCode).values({
            id: crypto.randomUUID(),
            deviceCode,
            userCode: Math.random().toString(36).slice(2, 10).toUpperCase(),
            status: "approved",
            expiresAt: new Date(Date.now() + 600_000),
            clientId: null,
            scope: "profile",
        });
        await env.KV.put(
            `device-key:${deviceCode}`,
            JSON.stringify({ key: "sk_device_key", expiresIn: null }),
            { expirationTtl: 600 },
        );

        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({ grant_type: DEVICE_GRANT, device_code: deviceCode }),
        );
        expect(res.status).toBe(200);
        // RFC 6749 §5.1 applies to every grant on the advertised endpoint
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        const body = (await res.json()) as {
            access_token: string;
            token_type: string;
        };
        expect(body.access_token).toBe("sk_device_key");
        expect(body.token_type).toBe("bearer");
    });

    test("scope narrowed to zero is echoed as an empty scope (RFC 6749 §5.1)", async () => {
        const code = crypto.randomUUID();
        await putCode(code, { scope: "" });
        const res = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(validTokenParams(code)),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { scope?: string };
        expect(body.scope).toBe("");
    });
});

describe("POST /api/oauth/code (consent-side code creation)", () => {
    test("requires a session", async () => {
        const res = await SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                apiKey: "sk_x",
                clientId: "pk_x",
                redirectUri: REDIRECT_URI,
                codeChallenge: await s256(VERIFIER),
                codeChallengeMethod: "S256",
            }),
        });
        expect(res.status).toBe(401);
    });

    async function requestCode(
        sessionToken: string,
        apiKey: string,
        clientId?: string,
    ) {
        return SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                apiKey,
                clientId,
                redirectUri: REDIRECT_URI,
                codeChallenge: await s256(VERIFIER),
                codeChallengeMethod: "S256",
            }),
        });
    }

    test("refuses another user's key, an App Key and an unknown key without issuing a code", async ({
        sessionToken,
        pubApiKey,
    }) => {
        const other = await createTestApiKey();
        for (const apiKey of [other.key, pubApiKey, "sk_unknown"]) {
            const response = await requestCode(sessionToken, apiKey);
            expect(response.status).toBe(400);
        }
        expect(
            (await env.KV.list({ prefix: "oauth-code:" })).keys,
        ).toHaveLength(0);
    }, 30000);

    test("a registered client cannot use an unattributed key or another app's key with the same redirect", async ({
        sessionToken,
        accountToken,
        apiKey,
    }) => {
        const registration = {
            name: "first-app",
            type: "publishable" as const,
            redirectUris: [REDIRECT_URI],
        };
        const first = await createApiKeyViaApi(accountToken, registration);
        const second = await createApiKeyViaApi(accountToken, {
            ...registration,
            name: "second-app",
        });
        const consent = {
            name: "first-grant",
            consent: {
                requestedClientId: first.key,
                redirectUri: REDIRECT_URI,
            },
        };
        const grant = await createApiKeyViaApi(accountToken, consent);
        for (const [key, clientId] of [
            [apiKey, first.key],
            [grant.key, second.key],
            [grant.key, undefined],
        ] as const) {
            const response = await requestCode(sessionToken, key, clientId);
            expect(response.status).toBe(400);
        }
        expect(
            (await env.KV.list({ prefix: "oauth-code:" })).keys,
        ).toHaveLength(0);
    }, 30000);

    test("refuses an App Key whose owner was banned after the grant was minted", async ({
        sessionToken,
        accountToken,
    }) => {
        const app = await createTestApiKey({
            type: "publishable",
            metadata: { redirectUris: [REDIRECT_URI] },
        });
        const grant = await createApiKeyViaApi(accountToken, {
            name: "banned-app-grant",
            consent: { requestedClientId: app.key, redirectUri: REDIRECT_URI },
        });
        await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?")
            .bind(app.userId)
            .run();

        const response = await requestCode(sessionToken, grant.key, app.key);
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("Unknown client_id");
        expect(
            (await env.KV.list({ prefix: "oauth-code:" })).keys,
        ).toHaveLength(0);
    }, 30000);

    test("full flow: register client, create code, exchange for token", async ({
        sessionToken,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird", "github");

        // Register the OAuth client: a pk_ App Key with a redirect allowlist
        const createRes = await SELF.fetch(`${BASE}/api/account/keys`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ name: "alp-test", type: "publishable" }),
        });
        expect(createRes.status).toBe(200);
        const client = (await createRes.json()) as { id: string; key: string };
        expect(client.key.startsWith("pk_")).toBe(true);

        const metaRes = await SELF.fetch(
            `${BASE}/api/account/keys/${client.id}`,
            {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({ redirectUris: [REDIRECT_URI] }),
            },
        );
        expect(metaRes.status).toBe(200);

        // Mint the key with the same app binding as the consent page.
        const grant = {
            name: "alp-test-grant",
            consent: {
                requestedClientId: client.key,
                redirectUri: REDIRECT_URI,
            },
            accountPermissions: ["profile"],
            expiresIn: 3600,
        };
        const { key: apiKey } = await createApiKeyViaApi(accountToken, grant);
        const codeRes = await SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                apiKey,
                clientId: client.key,
                redirectUri: REDIRECT_URI,
                scope: "profile",
                codeChallenge: await s256(VERIFIER),
                codeChallengeMethod: "S256",
                expiresIn: 3600,
            }),
        });
        expect(codeRes.status).toBe(200);
        const { code } = (await codeRes.json()) as { code: string };
        expect(code).toBeTruthy();

        // Client-side exchange, exactly what alp's backend will send
        const tokenRes = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                grant_type: "authorization_code",
                code,
                client_id: client.key,
                redirect_uri: REDIRECT_URI,
                code_verifier: VERIFIER,
            }),
        );
        expect(tokenRes.status).toBe(200);
        const token = (await tokenRes.json()) as {
            access_token: string;
            token_type: string;
            expires_in: number;
            scope: string;
        };
        expect(token.access_token).toBe(apiKey);
        expect(token.token_type).toBe("bearer");
        expect(token.expires_in).toBe(3600);
        expect(token.scope).toBe("profile");

        // The client_id names the app; signing in doesn't use it as a key.
        const clientRow = await drizzle(env.DB, {
            schema,
        }).query.apikey.findFirst({
            where: (key, { eq }) => eq(key.id, client.id),
        });
        expect(clientRow?.lastRequest).toBeNull();

        await mocks.clear();
        expect(
            mocks.tinybird.state.productEvents.filter(
                (row) => row.event === "authorize_granted",
            ),
        ).toEqual([
            expect.objectContaining({
                client_id: client.key,
                user_id: expect.any(String),
            }),
        ]);
    }, 30000);

    test("keyless client: code binds to its redirect and PKCE, not to a pk_", async ({
        sessionToken,
        apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");

        async function createKeylessCode(): Promise<string> {
            const res = await requestCode(sessionToken, apiKey);
            expect(res.status).toBe(200);
            return ((await res.json()) as { code: string }).code;
        }

        // The SDK sends an empty client_id when the app has no App Key.
        const tokenRes = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                ...validTokenParams(await createKeylessCode()),
                client_id: "",
            }),
        );
        expect(tokenRes.status).toBe(200);
        expect(
            ((await tokenRes.json()) as { access_token: string }).access_token,
        ).toBe(apiKey);

        // A keyless code can't be redeemed as some App Key's code...
        const asKeyed = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(validTokenParams(await createKeylessCode())),
        );
        expect(((await asKeyed.json()) as { error: string }).error).toBe(
            "invalid_grant",
        );

        // ...and an App Key's code can't be redeemed without its client_id.
        const keyedCode = crypto.randomUUID();
        await putCode(keyedCode);
        const { client_id: _, ...withoutClientId } =
            validTokenParams(keyedCode);
        const asKeyless = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost(withoutClientId),
        );
        expect(((await asKeyless.json()) as { error: string }).error).toBe(
            "invalid_grant",
        );
    }, 30000);

    test("rejects an unregistered redirect_uri", async ({
        sessionToken,
        apiKey,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird", "github");

        const createRes = await SELF.fetch(`${BASE}/api/account/keys`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ name: "alp-test", type: "publishable" }),
        });
        const client = (await createRes.json()) as { id: string; key: string };

        // No redirectUris registered at all → any redirect must be rejected
        const codeRes = await SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                apiKey,
                clientId: client.key,
                redirectUri: "https://evil.example/cb",
                codeChallenge: await s256(VERIFIER),
                codeChallengeMethod: "S256",
            }),
        });
        expect(codeRes.status).toBe(400);
        expect(await codeRes.text()).toContain(
            "redirect_uri is not registered",
        );
    }, 30000);

    test("rejects extra query params on a registered redirect_uri (exact match)", async ({
        sessionToken,
        apiKey,
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird", "github");

        const createRes = await SELF.fetch(`${BASE}/api/account/keys`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ name: "alp-test", type: "publishable" }),
        });
        const client = (await createRes.json()) as { id: string; key: string };
        await SELF.fetch(`${BASE}/api/account/keys/${client.id}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${accountToken}`,
            },
            body: JSON.stringify({ redirectUris: [REDIRECT_URI] }),
        });

        // The legacy flow tolerates appended query params; the code flow
        // must not — the code itself rides the query string.
        const codeRes = await SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                apiKey,
                clientId: client.key,
                redirectUri: `${REDIRECT_URI}?next=https://evil.example`,
                codeChallenge: await s256(VERIFIER),
                codeChallengeMethod: "S256",
            }),
        });
        expect(codeRes.status).toBe(400);
        expect(await codeRes.text()).toContain(
            "redirect_uri is not registered",
        );
    }, 30000);

    test("rejects a malformed code_challenge", async ({
        sessionToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const res = await SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                apiKey: "sk_x",
                clientId: "pk_x",
                redirectUri: REDIRECT_URI,
                codeChallenge: "too-short",
                codeChallengeMethod: "S256",
            }),
        });
        expect(res.status).toBe(400);
    }, 30000);
});

describe("Client ID Metadata Document clients", () => {
    const CLIENT_ID = "https://client.example/oauth/client.json";

    /** Serve the client's metadata document; other hosts keep the fixture mocks. */
    function serveClientMetadata() {
        const next = globalThis.fetch;
        vi.stubGlobal(
            "fetch",
            (input: RequestInfo | URL, init?: RequestInit) =>
                String(input) === CLIENT_ID
                    ? Promise.resolve(
                          Response.json({
                              client_id: CLIENT_ID,
                              client_name: "Example MCP Client",
                              redirect_uris: ["http://127.0.0.1/callback"],
                          }),
                      )
                    : next(input, init),
        );
    }

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function createCode(
        sessionToken: string,
        apiKey: string,
        redirectUri: string,
    ) {
        return await SELF.fetch(`${BASE}/api/oauth/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                apiKey,
                clientId: CLIENT_ID,
                redirectUri,
                codeChallenge: await s256(VERIFIER),
                codeChallengeMethod: "S256",
            }),
        });
    }

    test("full flow: listed loopback redirect on any port, then token exchange", async ({
        sessionToken,
        apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        serveClientMetadata();
        const redirectUri = "http://127.0.0.1:53682/callback";

        const codeRes = await createCode(sessionToken, apiKey, redirectUri);
        expect(codeRes.status).toBe(200);
        const { code } = (await codeRes.json()) as { code: string };

        const tokenRes = await SELF.fetch(
            `${BASE}/api/oauth/token`,
            formPost({
                grant_type: "authorization_code",
                code,
                client_id: CLIENT_ID,
                redirect_uri: redirectUri,
                code_verifier: VERIFIER,
            }),
        );
        expect(tokenRes.status).toBe(200);
        const token = (await tokenRes.json()) as { access_token: string };
        expect(token.access_token).toBe(apiKey);
    }, 30000);

    test("rejects a redirect_uri the document does not list", async ({
        sessionToken,
        apiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        serveClientMetadata();
        const codeRes = await createCode(
            sessionToken,
            apiKey,
            "https://evil.example/callback",
        );
        expect(codeRes.status).toBe(400);
    }, 30000);

    test("app-lookup names the client and its host", async () => {
        serveClientMetadata();
        const res = await SELF.fetch(
            `${BASE}/api/app-lookup?client_id=${encodeURIComponent(CLIENT_ID)}`,
        );
        expect(await res.json()).toEqual({
            found: true,
            clientHost: "client.example",
            appName: "Example MCP Client",
            redirectUris: ["http://127.0.0.1/callback"],
        });
    });
});

describe("GET /api/oauth/userinfo", () => {
    test("returns the same OIDC-shaped profile as the device alias", async ({
        sessionToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const res = await SELF.fetch(`${BASE}/api/oauth/userinfo`, {
            headers: {
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { sub: string };
        expect(body.sub).toBeTruthy();
        expect(body).toHaveProperty("email");
        expect(body).toHaveProperty("preferred_username");
    }, 30000);

    test("name/email require the profile permission for API keys", async ({
        mocks,
        accountToken,
    }) => {
        await mocks.enable("tinybird", "github");
        const mint = async (accountPermissions?: string[]) => {
            const res = await SELF.fetch(`${BASE}/api/account/keys`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${accountToken}`,
                },
                body: JSON.stringify({
                    name: "userinfo-scope-test",
                    ...(accountPermissions && { accountPermissions }),
                }),
            });
            expect(res.status).toBe(200);
            return ((await res.json()) as { key: string }).key;
        };

        // No profile scope granted → public identity only, no PII
        const bareKey = await mint();
        const bareRes = await SELF.fetch(`${BASE}/api/oauth/userinfo`, {
            headers: { Authorization: `Bearer ${bareKey}` },
        });
        expect(bareRes.status).toBe(200);
        const bare = (await bareRes.json()) as Record<string, unknown>;
        expect(bare.sub).toBeTruthy();
        expect(bare).toHaveProperty("preferred_username");
        expect(bare).not.toHaveProperty("name");
        expect(bare).not.toHaveProperty("email");

        // profile scope granted → PII included
        await expireKeyCreationCooldown();
        const profileKey = await mint(["profile"]);
        const profileRes = await SELF.fetch(`${BASE}/api/oauth/userinfo`, {
            headers: { Authorization: `Bearer ${profileKey}` },
        });
        expect(profileRes.status).toBe(200);
        const profiled = (await profileRes.json()) as Record<string, unknown>;
        expect(profiled).toHaveProperty("email");
    }, 30000);
});
