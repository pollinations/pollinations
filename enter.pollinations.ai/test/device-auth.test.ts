import { createExecutionContext, env, SELF } from "cloudflare:test";
import { signSessionToken } from "@shared/auth/session-token.ts";
import * as schema from "@shared/db/better-auth.ts";
import { inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, vi } from "vitest";
import worker from "../src/index.ts";
import { deleteExpiredDeviceCodes } from "../src/routes/device.ts";
import { createApiKeyViaApi, test } from "./fixtures.ts";

const BASE = "http://localhost:3000";

/** Insert a device code directly into D1. */
async function insertDeviceCode(
    overrides: Partial<typeof schema.deviceCode.$inferInsert> = {},
) {
    const db = drizzle(env.DB, { schema });
    const row = {
        id: crypto.randomUUID(),
        deviceCode: crypto.randomUUID(),
        userCode: Math.random().toString(36).slice(2, 10).toUpperCase(),
        status: "pending",
        expiresAt: new Date(Date.now() + 600_000),
        clientId: null,
        scope: "generate",
        ...overrides,
    };
    await db.insert(schema.deviceCode).values(row);
    return row;
}

function createDeviceKey(
    accountToken: string,
    userCode: string,
    accountPermissions: string[] = [],
    requestedClientId?: string,
) {
    const options = {
        name: "device-test",
        consent: { deviceUserCode: userCode, requestedClientId },
        accountPermissions,
    };
    return createApiKeyViaApi(accountToken, options);
}

describe("Device Authorization Flow", () => {
    test("POST /api/device/code issues device and user codes", async ({
        mocks,
        pubApiKey,
    }) => {
        await mocks.enable("tinybird");
        const res = await SELF.fetch(`${BASE}/api/device/code`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                client_id: pubApiKey,
                scope: "generate",
            }),
        });
        const body = (await res.json()) as {
            device_code: string;
            user_code: string;
            verification_uri: string;
            verification_uri_complete: string;
            expires_in: number;
            interval: number;
        };
        expect(res.status).toBe(200);
        expect(body.device_code).toBeTruthy();
        expect(body.user_code).toHaveLength(8);
        expect(body.verification_uri).toContain("/device");
        expect(body.verification_uri_complete).toContain(
            `user_code=${body.user_code}`,
        );
        expect(body.expires_in).toBe(1800);
        expect(body.interval).toBe(10);

        // Verify the code was persisted — info endpoint should return it
        const infoRes = await SELF.fetch(
            `${BASE}/api/device/info?user_code=${body.user_code}`,
        );
        expect(infoRes.status).toBe(200);
        const info = (await infoRes.json()) as {
            status: string;
            scope: string;
        };
        expect(info.status).toBe("pending");
        expect(info.scope).toBe("generate");
        await mocks.clear();
        expect(mocks.tinybird.state.productEvents).toContainEqual(
            expect.objectContaining({
                event: "device_code_issued",
                user_id: "",
                client_id: pubApiKey,
                flow_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
            }),
        );
    });

    test("limits device code issuance by IP before client lookup or insertion", async () => {
        const prepare = vi.fn();
        const limit = vi.fn(async () => ({ success: false }));
        const response = await worker.fetch(
            new Request(`${BASE}/api/device/code`, {
                method: "POST",
                headers: { "CF-Connecting-IP": "192.0.2.1" },
                body: JSON.stringify({ client_id: "example" }),
            }),
            {
                ...env,
                DB: { prepare } as unknown as D1Database,
                ACTION_RATE_LIMITER: { limit },
            },
            createExecutionContext(),
        );

        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
        expect(limit).toHaveBeenCalledWith({ key: "device-code:ip:192.0.2.1" });
        expect(prepare).not.toHaveBeenCalled();
    });

    test.each([
        ["DEVICE_CODE_APP_RATE_LIMITER", expect.stringMatching(/^app:/)],
        ["PUBLIC_ROUTE_RATE_LIMITER", "/api/device/code"],
    ])(
        "%s refuses a device code flood over many IPs before D1",
        async (binding, key) => {
            const prepare = vi.fn();
            const limit = vi.fn(async () => ({ success: false }));
            const response = await worker.fetch(
                new Request(`${BASE}/api/device/code`, {
                    method: "POST",
                    body: JSON.stringify({ client_id: "pk_example" }),
                }),
                {
                    ...env,
                    DB: { prepare } as unknown as D1Database,
                    [binding]: { limit },
                },
                createExecutionContext(),
            );

            expect(response.status).toBe(429);
            expect(limit).toHaveBeenCalledWith({ key });
            expect(prepare).not.toHaveBeenCalled();
        },
    );

    test.each([
        ["GET", "/api/device/info?user_code=ABCD2345", "/api/device/info"],
        ["GET", "/api/app-lookup?client_id=pk_example", "/api/app-lookup"],
        ["GET", "/api/x402/keys/5", "/api/x402/keys/"],
        ["GET", "/api/auth/callback/github?state=x", "/api/auth/callback/"],
        ["POST", "/api/auth/sign-in/social", "/api/auth/sign-in/social"],
        ["POST", "/api/auth/sign-out", "/api/auth/sign-out"],
        ["GET", "/api/auth/oauth2/userinfo", "/api/auth/oauth2/"],
        ["POST", "/api/referral?ref=image", "/api/referral"],
        ["POST", "/api/analytics/website-page-view", "/api/analytics/"],
    ])(
        "%s %s is capped as a whole route before D1",
        async (method, path, key) => {
            const prepare = vi.fn();
            const limit = vi.fn(async () => ({ success: false }));
            const response = await worker.fetch(
                new Request(`${BASE}${path}`, { method }),
                {
                    ...env,
                    DB: { prepare } as unknown as D1Database,
                    PUBLIC_ROUTE_RATE_LIMITER: { limit },
                },
                createExecutionContext(),
            );

            expect(response.status).toBe(429);
            expect(limit).toHaveBeenCalledWith({ key });
            expect(prepare).not.toHaveBeenCalled();
        },
    );

    test("one visitor over its share of a public route leaves the total to others", async () => {
        const flooder = "/api/app-lookup:ip:2001:0db8:0001:0002";
        const ipLimit = vi.fn(async ({ key }: { key: string }) => ({
            success: key !== flooder,
        }));
        const totalLimit = vi.fn(async () => ({ success: true }));
        const lookup = (headers: Record<string, string>) =>
            worker.fetch(
                new Request(`${BASE}/api/app-lookup?client_id=pk_example`, {
                    headers,
                }),
                {
                    ...env,
                    PUBLIC_ROUTE_IP_RATE_LIMITER: { limit: ipLimit },
                    PUBLIC_ROUTE_RATE_LIMITER: { limit: totalLimit },
                },
                createExecutionContext(),
            );

        // Every address in one IPv6 /64 is one visitor, refused before the
        // total counts it.
        for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:ffff::2"])
            expect((await lookup({ "CF-Connecting-IP": ip })).status).toBe(429);
        expect(totalLimit).not.toHaveBeenCalled();

        // Another visitor, and gen's internal calls without an address, still
        // get through.
        expect(
            (await lookup({ "CF-Connecting-IP": "203.0.113.7" })).status,
        ).toBe(200);
        expect((await lookup({})).status).toBe(200);
        expect(ipLimit.mock.calls.map(([call]) => call.key)).toEqual([
            flooder,
            flooder,
            "/api/app-lookup:ip:203.0.113.7",
        ]);
        expect(totalLimit).toHaveBeenCalledTimes(2);
    });

    test("one session has one allowance however its cookie is written", async ({
        sessionToken,
    }) => {
        const limit = vi.fn(async () => ({ success: true }));
        const name = "better-auth.session_token";
        const [token, signature] = decodeURIComponent(sessionToken).split(".");
        const cookies = [
            `${name}=${sessionToken}`,
            `${name}=${token}.${encodeURIComponent(signature)}`,
            `other=1;  ${name}="${token}.${signature}"`,
            // Authentication reads the first of two cookies with one name.
            `${name}=${sessionToken}; ${name}=made-up.signature`,
            // The name this environment does not use is not a session.
            `${name}=${sessionToken}; __Secure-${name}=made-up.signature`,
        ];
        for (const Cookie of cookies) {
            const response = await worker.fetch(
                new Request(`${BASE}/api/auth/get-session`, {
                    headers: { Cookie },
                }),
                { ...env, SESSION_COOKIE_RATE_LIMITER: { limit } },
                createExecutionContext(),
            );
            expect(await response.json()).toMatchObject({
                user: { id: expect.any(String) },
            });
        }
        expect(limit).toHaveBeenCalledTimes(cookies.length);
        expect(new Set(limit.mock.calls.map(([call]) => call.key)).size).toBe(
            1,
        );
    });

    test("a session over its allowance is refused before D1", async ({
        sessionToken,
    }) => {
        const prepare = vi.fn();
        const response = await worker.fetch(
            new Request(`${BASE}/api/auth/get-session`, {
                headers: {
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
            }),
            {
                ...env,
                DB: { prepare } as unknown as D1Database,
                SESSION_COOKIE_RATE_LIMITER: {
                    limit: async () => ({ success: false }),
                },
            },
            createExecutionContext(),
        );
        expect(response.status).toBe(429);
        expect(prepare).not.toHaveBeenCalled();
    });

    test("a device poll over the shared allowance is told to slow down, then completes", async () => {
        const limit = vi.fn(async () => ({ success: false }));
        const writeDataPoint = vi.fn();
        const bindings = {
            ...env,
            PUBLIC_ROUTE_RATE_LIMITER: { limit },
            REFUSAL_METRICS: { writeDataPoint },
            REFUSAL_SERVICE: "enter",
        };
        const poll = () =>
            worker.fetch(
                new Request(`${BASE}/api/device/token`, {
                    method: "POST",
                    body: JSON.stringify({ device_code: "unknown-code" }),
                }),
                bindings,
                createExecutionContext(),
            );
        const refused = await poll();
        expect(refused.status).toBe(400);
        expect(refused.headers.get("Retry-After")).toBe("10");
        expect(await refused.json()).toEqual({ error: "slow_down" });
        expect(limit).toHaveBeenCalledWith({ key: "device-token-lookup" });
        expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith({
            doubles: [1],
            indexes: ["enter:PUBLIC_ROUTE_RATE_LIMITER"],
            blobs: [
                "enter",
                "/api/device/token",
                "PUBLIC_ROUTE_RATE_LIMITER",
                expect.any(String),
            ],
        });

        limit.mockResolvedValue({ success: true });
        const later = await poll();
        expect(await later.json()).toMatchObject({ error: "invalid_grant" });
        expect(writeDataPoint).toHaveBeenCalledTimes(1);
    });

    test("the token endpoints refuse an oversized body before parsing it", async () => {
        for (const path of ["/api/device/token", "/api/oauth/token"]) {
            const response = await SELF.fetch(`${BASE}${path}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: `{"device_code":"${"x".repeat(9 * 1024 * 1024)}"}`,
            });
            expect(response.status).toBe(413);
            await response.body?.cancel();
        }
    });

    test("both token endpoints pace the same code and reject excess polls before D1", async () => {
        const prepare = vi.fn();
        const ipLimit = vi.fn(async () => ({ success: true }));
        const codeLimit = vi.fn(async () => ({ success: false }));
        const bindings = {
            ...env,
            DB: { prepare } as unknown as D1Database,
            DEVICE_POLL_IP_RATE_LIMITER: { limit: ipLimit },
            DEVICE_POLL_RATE_LIMITER: { limit: codeLimit },
        };
        for (const endpoint of ["device", "oauth"]) {
            const response = await worker.fetch(
                new Request(`${BASE}/api/${endpoint}/token`, {
                    method: "POST",
                    headers: { "CF-Connecting-IP": "192.0.2.1" },
                    body: JSON.stringify({
                        device_code: "example-code",
                        grant_type:
                            "urn:ietf:params:oauth:grant-type:device_code",
                    }),
                }),
                bindings,
                createExecutionContext(),
            );
            expect(response.status).toBe(400);
            expect(response.headers.get("Retry-After")).toBe("10");
            expect(await response.json()).toEqual({ error: "slow_down" });
        }
        expect(ipLimit).toHaveBeenCalledWith({ key: "ip:192.0.2.1" });
        expect(codeLimit).toHaveBeenCalledTimes(2);
        expect(codeLimit).toHaveBeenCalledWith({
            key: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(codeLimit.mock.calls[0]).toEqual(codeLimit.mock.calls[1]);

        ipLimit.mockResolvedValueOnce({ success: false });
        const response = await worker.fetch(
            new Request(`${BASE}/api/device/token`, {
                method: "POST",
                body: JSON.stringify({ device_code: "another-code" }),
            }),
            bindings,
            createExecutionContext(),
        );
        expect(await response.json()).toEqual({ error: "slow_down" });
        expect(codeLimit).toHaveBeenCalledTimes(2);
        expect(prepare).not.toHaveBeenCalled();
    });

    test("POST /api/device/code accepts form encoding (RFC 8628 §3.1)", async ({
        pubApiKey,
    }) => {
        // Off-the-shelf clients discovering the endpoint via RFC 8414
        // metadata send application/x-www-form-urlencoded, not JSON.
        const res = await SELF.fetch(`${BASE}/api/device/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
                client_id: pubApiKey,
                scope: "profile",
            }).toString(),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { user_code: string };

        // client_id/scope must not be silently dropped
        const infoRes = await SELF.fetch(
            `${BASE}/api/device/info?user_code=${body.user_code}`,
        );
        const info = (await infoRes.json()) as {
            clientId: string | null;
            scope: string;
        };
        expect(info.scope).toBe("profile");
        expect(info.clientId).toBe(pubApiKey);
    });

    test("a repeated device code request for one app costs D1 only its insert", async ({
        pubApiKey,
    }) => {
        const request = () =>
            SELF.fetch(`${BASE}/api/device/code`, {
                method: "POST",
                body: JSON.stringify({ client_id: pubApiKey }),
            });
        expect((await request()).status).toBe(200);

        const prepare = vi.spyOn(env.DB, "prepare");
        try {
            expect((await request()).status).toBe(200);
            expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([
                expect.stringContaining('insert into "device_code"'),
            ]);
        } finally {
            prepare.mockRestore();
        }
    });

    test("POST /api/device/code stores the models, budget and expiry to pre-fill", async () => {
        type Info = {
            models: string[] | null;
            budget: number | null;
            expiry: number | null;
        };
        const issue = async (init: RequestInit) => {
            const res = await SELF.fetch(`${BASE}/api/device/code`, {
                method: "POST",
                ...init,
            });
            expect(res.status, await res.clone().text()).toBe(200);
            const { user_code } = (await res.json()) as { user_code: string };
            const info = await SELF.fetch(
                `${BASE}/api/device/info?user_code=${user_code}`,
            );
            return (await info.json()) as Info;
        };

        // JSON clients send numbers and arrays.
        expect(
            await issue({
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    models: ["image", "text"],
                    budget: 2.5,
                    expiry: 30,
                }),
            }),
        ).toMatchObject({ models: ["image", "text"], budget: 2.5, expiry: 30 });

        // Forms send strings, like the /authorize query parameters.
        expect(
            await issue({
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body: new URLSearchParams({
                    models: "black-forest-labs/flux.1-schnell, text",
                    budget: "0",
                    expiry: "0.5",
                }).toString(),
            }),
        ).toMatchObject({
            models: ["black-forest-labs/flux.1-schnell", "text"],
            budget: 0,
            expiry: 0.5,
        });

        // Without them, the consent page keeps its own defaults.
        expect(
            await issue({
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({}),
            }),
        ).toMatchObject({ models: null, budget: null, expiry: null });
    });

    test("POST /api/device/code rejects invalid models, budget or expiry", async () => {
        for (const [field, value] of [
            ["budget", -1],
            ["budget", "ten"],
            ["budget", false],
            ["budget", []],
            ["expiry", [null]],
            ["expiry", { toString: null }],
            ["expiry", 0],
            ["expiry", "soon"],
            ["expiry", {}],
            // Key creation rejects these lifetimes (0 s, past year 275760).
            ["expiry", 0.000001],
            ["expiry", 1e308],
            ["models", "text image"],
            ["models", Array(51).fill("text").join(",")],
            // Other JSON types arrive as their JSON text, which names no model.
            ["models", { model: "text" }],
            ["models", [["text"]]],
            ["models", ["text", 42]],
            ["models", []],
        ] as const) {
            const res = await SELF.fetch(`${BASE}/api/device/code`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ [field]: value }),
            });
            expect(res.status, `${field}=${JSON.stringify(value)}`).toBe(400);
            const body = (await res.json()) as {
                error: string;
                error_description: string;
            };
            expect(body.error).toBe("invalid_request");
            expect(body.error_description).toContain(field);
        }
    });

    test("POST /api/device/code rejects an unknown client_id", async () => {
        const res = await SELF.fetch(`${BASE}/api/device/code`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                client_id: "pk_TOTALLY_BOGUS",
                scope: "generate",
            }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
            error: "invalid_client",
            error_description: "Unknown or revoked client_id",
        });
    });

    test("GET /api/device/info with valid code returns pending", async () => {
        const device = await insertDeviceCode();
        const res = await SELF.fetch(
            `${BASE}/api/device/info?user_code=${device.userCode}`,
        );
        const info = (await res.json()) as { status: string; scope: string };
        expect(res.status).toBe(200);
        expect(info.status).toBe("pending");
        expect(info.scope).toBe("generate");
    });

    test("GET /api/device/info with invalid code returns 400", async () => {
        const res = await SELF.fetch(
            `${BASE}/api/device/info?user_code=INVALID`,
        );
        expect(res.status).toBe(400);
    });

    test("deny flow: token returns access_denied after deny", async ({
        sessionToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const device = await insertDeviceCode();

        // Only the signed-in user who sees the code may deny it.
        const anonymous = await SELF.fetch(`${BASE}/api/device/deny`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userCode: device.userCode }),
        });
        expect(anonymous.status).toBe(401);

        const denyRes = await SELF.fetch(`${BASE}/api/device/deny`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({ userCode: device.userCode }),
        });
        expect(denyRes.status).toBe(200);

        const tokenRes = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_code: device.deviceCode }),
        });
        const body = (await tokenRes.json()) as { error: string };
        expect(tokenRes.status).toBe(400);
        expect(body.error).toBe("access_denied");
        await mocks.clear();
        expect(
            mocks.tinybird.state.productEvents.filter((row) =>
                String(row.event).startsWith("device_"),
            ),
        ).toEqual([
            expect.objectContaining({
                event: "device_denied",
                flow_id: device.id,
                client_id: "",
                user_id: expect.any(String),
            }),
        ]);
    }, 30000);

    test("expired code returns error on info and token", async () => {
        const device = await insertDeviceCode({
            expiresAt: new Date(Date.now() - 1000),
        });

        const infoRes = await SELF.fetch(
            `${BASE}/api/device/info?user_code=${device.userCode}`,
        );
        expect(infoRes.status).toBe(400);
        const infoBody = (await infoRes.json()) as { error: string };
        expect(infoBody.error).toBe("expired_token");

        const tokenRes = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_code: device.deviceCode }),
        });
        expect(tokenRes.status).toBe(400);
        const tokenBody = (await tokenRes.json()) as { error: string };
        expect(tokenBody.error).toBe("expired_token");
    });

    test("an oversized device code request is refused before D1", async () => {
        const prepare = vi.fn();
        const response = await worker.fetch(
            new Request(`${BASE}/api/device/code`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ scope: "generate ".repeat(200) }),
            }),
            { ...env, DB: { prepare } as unknown as D1Database },
            createExecutionContext(),
        );

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({
            error: "invalid_request",
        });
        expect(prepare).not.toHaveBeenCalled();
    });

    test("the cron deletes codes only an hour after they expire", async () => {
        const hour = 3_600_000;
        const old = await insertDeviceCode({
            expiresAt: new Date(Date.now() - 2 * hour),
        });
        const recent = await insertDeviceCode({
            expiresAt: new Date(Date.now() - 60_000),
        });
        const live = await insertDeviceCode();

        await deleteExpiredDeviceCodes(env.DB);

        const db = drizzle(env.DB, { schema });
        const left = await db.query.deviceCode.findMany({
            where: inArray(schema.deviceCode.id, [old.id, recent.id, live.id]),
        });
        expect(left.map((row) => row.id).sort()).toEqual(
            [recent.id, live.id].sort(),
        );
    });

    test("client_id mismatch returns invalid_client on token", async () => {
        const device = await insertDeviceCode({ clientId: "app-a" });
        const res = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                device_code: device.deviceCode,
                client_id: "app-b",
            }),
        });
        const body = (await res.json()) as { error: string };
        expect(res.status).toBe(400);
        expect(body.error).toBe("invalid_client");
    });

    test("POST /api/device/token before approval returns authorization_pending", async () => {
        const device = await insertDeviceCode();
        const res = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_code: device.deviceCode }),
        });
        const body = (await res.json()) as { error: string };
        expect(res.status).toBe(400);
        expect(body.error).toBe("authorization_pending");
    });

    test("malformed token bodies return 400 invalid_request, never 500 or SQL", async () => {
        const bodies = [
            "not json",
            JSON.stringify({ device_code: { a: 1 } }),
            JSON.stringify({ device_code: 123 }),
            "null",
            "[]",
            "false",
        ];
        for (const body of bodies) {
            const res = await SELF.fetch(`${BASE}/api/device/token`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
            });
            const text = await res.text();
            expect(res.status).toBe(400);
            expect(text).not.toContain("Failed query");
            const parsed = JSON.parse(text) as { error: string };
            expect(parsed.error).toBe("invalid_request");
        }
    });

    test("POST /api/device/token accepts form-encoded device codes", async () => {
        const device = await insertDeviceCode();
        const res = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ device_code: device.deviceCode }),
        });
        const body = (await res.json()) as { error: string };
        expect(res.status).toBe(400);
        expect(body.error).toBe("authorization_pending");
    });

    test("POST /api/device/code with a JSON null body still issues a code", async () => {
        const res = await SELF.fetch(`${BASE}/api/device/code`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "null",
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { device_code: string };
        expect(body.device_code).toBeTruthy();
    });

    test("malformed deny bodies return 400, never 500", async ({
        sessionToken,
    }) => {
        const bodies = [
            "not json",
            JSON.stringify({ userCode: { a: 1 } }),
            "null",
        ];
        for (const body of bodies) {
            const res = await SELF.fetch(`${BASE}/api/device/deny`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
                body,
            });
            const text = await res.text();
            expect(res.status).toBe(400);
            expect(text).not.toContain("Failed query");
        }
    });

    test("POST /api/device/approve without auth returns 401", async () => {
        const res = await SELF.fetch(`${BASE}/api/device/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userCode: "XXXX",
                apiKey: "sk_test",
                apiKeyId: "id",
            }),
        });
        expect(res.status).toBe(401);
    });

    test("full flow: approve device code, poll for key", async ({
        sessionToken,
        accountToken,
        pubApiKey,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const device = await insertDeviceCode({ clientId: pubApiKey });

        // Get the user ID from session
        const sessionRes = await SELF.fetch(`${BASE}/api/auth/get-session`, {
            headers: {
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
        });
        const session = (await sessionRes.json()) as {
            user: { id: string };
        };
        const { key, id: keyId } = await createDeviceKey(
            accountToken,
            device.userCode,
            [],
            pubApiKey,
        );

        // Approve the device code
        const approveRes = await SELF.fetch(`${BASE}/api/device/approve`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                userCode: device.userCode,
                apiKey: key,
                apiKeyId: keyId,
                scope: "generate",
            }),
        });
        expect(approveRes.status).toBe(200);

        // A poll while all polls together are over their allowance is told
        // to slow down, and the login still completes on the next poll.
        const poll = (allowed: boolean) =>
            worker.fetch(
                new Request(`${BASE}/api/device/token`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        device_code: device.deviceCode,
                        client_id: pubApiKey,
                    }),
                }),
                {
                    ...env,
                    DEVICE_POLL_RATE_LIMITER: undefined,
                    PUBLIC_ROUTE_RATE_LIMITER: {
                        limit: async () => ({ success: allowed }),
                    },
                },
                createExecutionContext(),
            );
        const slowed = await poll(false);
        expect(await slowed.json()).toEqual({ error: "slow_down" });

        const tokenRes = await poll(true);
        const tokenBody = (await tokenRes.json()) as {
            access_token: string;
            token_type: string;
            scope?: string;
        };
        expect(tokenRes.status).toBe(200);
        expect(tokenBody.access_token).toBe(key);
        expect(tokenBody.token_type).toBe("bearer");
        expect(tokenBody.scope).toBe("generate");

        // Replay protection: row deleted, so polling returns invalid_grant
        const replayRes = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                device_code: device.deviceCode,
                client_id: pubApiKey,
            }),
        });
        const replayBody = (await replayRes.json()) as { error: string };
        expect(replayRes.status).toBe(400);
        expect(replayBody.error).toBe("invalid_grant");

        await mocks.clear();
        expect(
            mocks.tinybird.state.productEvents.filter((row) =>
                String(row.event).startsWith("device_"),
            ),
        ).toEqual([
            expect.objectContaining({
                event: "device_approved",
                flow_id: device.id,
                client_id: pubApiKey,
                user_id: session.user.id,
            }),
            expect.objectContaining({
                event: "device_token_issued",
                flow_id: device.id,
                client_id: pubApiKey,
                user_id: session.user.id,
            }),
        ]);
    }, 30000);

    test("an approved key waits as long as its device code", async ({
        sessionToken,
        accountToken,
    }) => {
        const expiresAt = new Date(Date.now() + 25 * 60_000);
        const device = await insertDeviceCode({ expiresAt });
        const { key, id } = await createDeviceKey(
            accountToken,
            device.userCode,
        );
        const approveRes = await SELF.fetch(`${BASE}/api/device/approve`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                userCode: device.userCode,
                apiKey: key,
                apiKeyId: id,
            }),
        });
        expect(approveRes.status).toBe(200);

        const kvKey = `device-key:${device.deviceCode}`;
        const { keys } = await env.KV.list({ prefix: kvKey });
        expect(keys[0]?.expiration).toBeGreaterThanOrEqual(
            Math.floor(expiresAt.getTime() / 1000) - 5,
        );

        // KV may not show the key at the CLI's location yet: keep polling.
        await env.KV.delete(kvKey);
        const tokenRes = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_code: device.deviceCode }),
        });
        expect(tokenRes.status).toBe(400);
        expect(((await tokenRes.json()) as { error: string }).error).toBe(
            "authorization_pending",
        );
    });

    test("approve with narrowed scope echoes the granted scope (RFC 6749 §5.1)", async ({
        sessionToken,
        accountToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");

        const approveAndExchange = async (
            requestedScope: string,
            grantedScope: string,
        ) => {
            const device = await insertDeviceCode({ scope: requestedScope });
            const { key, id: keyId } = await createDeviceKey(
                accountToken,
                device.userCode,
                grantedScope.split(" ").filter(Boolean),
            );
            const approveRes = await SELF.fetch(`${BASE}/api/device/approve`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
                body: JSON.stringify({
                    userCode: device.userCode,
                    apiKey: key,
                    apiKeyId: keyId,
                    scope: grantedScope,
                }),
            });
            expect(approveRes.status).toBe(200);
            const tokenRes = await SELF.fetch(`${BASE}/api/device/token`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ device_code: device.deviceCode }),
            });
            expect(tokenRes.status).toBe(200);
            return (await tokenRes.json()) as { scope?: string };
        };

        // User unchecked "keys" on the consent screen
        const narrowed = await approveAndExchange("usage keys", "usage");
        expect(narrowed.scope).toBe("usage");

        // Narrowed to zero: "" must still be echoed, not omitted
        const zeroed = await approveAndExchange("usage", "");
        expect(zeroed.scope).toBe("");
    }, 30000);

    test("approval checks ownership and derives the grant from the actual key", async ({
        sessionToken,
        accountToken,
    }) => {
        const device = await insertDeviceCode({
            scope: "usage",
            clientId: null,
        });
        const userId = "other-device-owner";
        await drizzle(env.DB).insert(schema.user).values({
            id: userId,
            name: "Other",
            email: "other@example.test",
        });
        const otherToken = await signSessionToken(env, userId);
        const otherOwner = await createDeviceKey(otherToken, device.userCode, [
            "usage",
        ]);
        const broader = await createDeviceKey(accountToken, device.userCode, [
            "usage",
            "keys",
        ]);
        const other = await createDeviceKey(accountToken, "OTHER", ["usage"]);
        const valid = await createDeviceKey(accountToken, device.userCode, [
            "usage",
        ]);
        const approve = ({ key, id }: typeof valid, scope?: string) =>
            SELF.fetch(`${BASE}/api/device/approve`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
                body: JSON.stringify({
                    userCode: device.userCode,
                    apiKey: key,
                    apiKeyId: id,
                    scope,
                }),
            });
        expect((await approve(otherOwner, "usage")).status).toBe(400);
        expect((await approve(broader, "usage")).status).toBe(400);
        expect((await approve(broader)).status).toBe(400);
        expect((await approve(other, "usage")).status).toBe(400);
        expect((await approve({ ...valid, id: other.id })).status).toBe(400);
        expect(await env.KV.get(`device-key:${device.deviceCode}`)).toBeNull();
        expect((await approve(valid, "usage keys")).status).toBe(200);
        const stored = await env.KV.get<{ scope: string }>(
            `device-key:${device.deviceCode}`,
            "json",
        );
        expect(stored?.scope).toBe("usage");
    }, 30000);

    test("an app device code requires a key attributed to that app", async ({
        sessionToken,
        accountToken,
        pubApiKey,
    }) => {
        const device = await insertDeviceCode({ clientId: pubApiKey });
        const unbound = await createDeviceKey(accountToken, device.userCode);
        const approve = ({ key, id }: typeof unbound) =>
            SELF.fetch(`${BASE}/api/device/approve`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
                body: JSON.stringify({
                    userCode: device.userCode,
                    apiKey: key,
                    apiKeyId: id,
                }),
            });
        expect((await approve(unbound)).status).toBe(400);
        expect(await env.KV.get(`device-key:${device.deviceCode}`)).toBeNull();
        const bound = await createDeviceKey(
            accountToken,
            device.userCode,
            [],
            pubApiKey,
        );
        expect((await approve(bound)).status).toBe(200);
    });

    test("approve echoes a valid expiresIn as the token's expires_in", async ({
        sessionToken,
        accountToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const device = await insertDeviceCode();
        const { key, id } = await createDeviceKey(
            accountToken,
            device.userCode,
        );
        const approveRes = await SELF.fetch(`${BASE}/api/device/approve`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({
                userCode: device.userCode,
                apiKey: key,
                apiKeyId: id,
                expiresIn: 604800,
            }),
        });
        expect(approveRes.status).toBe(200);

        const tokenRes = await SELF.fetch(`${BASE}/api/device/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_code: device.deviceCode }),
        });
        expect(tokenRes.status).toBe(200);
        const tokenBody = (await tokenRes.json()) as { expires_in?: number };
        expect(tokenBody.expires_in).toBe(604800);
    }, 30000);

    const invalidExpiresIn: [string, unknown][] = [
        ["outside the Date range", 1e15],
        ["negative", -60],
        ["zero", 0],
        ["fractional", 1.5],
        ["a string", "3600"],
    ];
    for (const [label, expiresIn] of invalidExpiresIn) {
        test(`approve rejects an expiresIn that is ${label}`, async ({
            sessionToken,
            mocks,
        }) => {
            await mocks.enable("tinybird", "github");
            const device = await insertDeviceCode();
            const approveRes = await SELF.fetch(`${BASE}/api/device/approve`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
                body: JSON.stringify({
                    userCode: device.userCode,
                    apiKey: "sk_test_device_expiry",
                    apiKeyId: "key-id",
                    expiresIn,
                }),
            });
            expect(approveRes.status).toBe(400);

            // Nothing was parked for the CLI and the code is still pending
            expect(
                await env.KV.get(`device-key:${device.deviceCode}`),
            ).toBeNull();
            const db = drizzle(env.DB, { schema });
            const row = await db.query.deviceCode.findFirst({
                where: (t, { eq }) => eq(t.id, device.id),
            });
            expect(row?.status).toBe("pending");
        }, 30000);
    }

    test("approve still requires userCode, apiKey and apiKeyId", async ({
        sessionToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const device = await insertDeviceCode();
        const res = await SELF.fetch(`${BASE}/api/device/approve`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
            body: JSON.stringify({ userCode: device.userCode, apiKey: "" }),
        });
        expect(res.status).toBe(400);
    }, 30000);

    test("GET /api/device/userinfo returns OIDC-shaped profile", async ({
        sessionToken,
        mocks,
    }) => {
        await mocks.enable("tinybird", "github");
        const res = await SELF.fetch(`${BASE}/api/device/userinfo`, {
            headers: {
                Cookie: `better-auth.session_token=${sessionToken}`,
            },
        });
        const body = (await res.json()) as {
            sub: string;
            name: string;
            preferred_username: string | null;
        };
        expect(res.status).toBe(200);
        expect(body.sub).toBeTruthy();
        expect(body.name).toBeTruthy();
        expect(body).toHaveProperty("email");
        expect(body).toHaveProperty("picture");
        expect(body).toHaveProperty("preferred_username");
    }, 30000);
});
