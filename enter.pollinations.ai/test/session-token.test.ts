import {
    createExecutionContext,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { format } from "node:util";
import { authenticateApiKeyRequest } from "@shared/auth/api-key.ts";
import {
    signSessionToken,
    verifySessionToken,
} from "@shared/auth/session-token.ts";
import { PUBLIC_URLS, STAGING_WORKERS } from "@shared/public-urls.ts";
import { expect, vi } from "vitest";
import { createAuth } from "../src/auth.ts";
import worker from "../src/index.ts";
import { mintAccountToken, test } from "./fixtures.ts";

const BASE = "http://localhost:3000";

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

test("a session token acts as the account owner on the account API", async ({
    sessionToken,
}) => {
    const token = await mintAccountToken(sessionToken);

    const created = await SELF.fetch(`${BASE}/api/account/keys`, {
        method: "POST",
        headers: { ...bearer(token), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "made-in-dashboard" }),
    });
    expect(created.status).toBe(200);
    const key = (await created.json()) as {
        id: string;
        metadata: Record<string, unknown>;
    };
    expect(key.metadata.createdVia).toBe("dashboard");
    expect(key.metadata.createdByApiKeyId).toBeUndefined();

    const listed = await SELF.fetch(`${BASE}/api/account/keys`, {
        headers: bearer(token),
    });
    expect(listed.status).toBe(200);
    const { data } = (await listed.json()) as { data: { id: string }[] };
    expect(data.map((row) => row.id)).toContain(key.id);

    const balance = await SELF.fetch(`${BASE}/api/account/balance`, {
        headers: bearer(token),
    });
    expect(await balance.json()).toHaveProperty("accountBalance");
});

test("session tokens stay in the issuing deployment even with one signing secret", async ({
    sessionToken,
}) => {
    const token = await mintAccountToken(sessionToken);
    const userId = await verifySessionToken(token, env);
    const production = { ...env, ENVIRONMENT: "production" };
    const staging = {
        ...env,
        ENVIRONMENT: "staging",
        BETTER_AUTH_URL: PUBLIC_URLS.enter.staging,
        STAGING_ALLOWED_EMAILS: "test@example.com",
    };
    const preview = { ...staging, BETTER_AUTH_URL: STAGING_WORKERS.enter };
    // Legacy Gen has no BETTER_AUTH_URL. The preview uses Enter's origin on both Workers.
    const deployments = [
        { enter: production, gen: production },
        { enter: staging, gen: { ...staging, BETTER_AUTH_URL: undefined } },
        {
            enter: preview,
            gen: { ...preview, BETTER_AUTH_URL: `${STAGING_WORKERS.enter}/` },
        },
    ];
    for (const issuer of deployments) {
        const signed = await signSessionToken(issuer.enter, userId);
        for (const receiver of deployments) {
            const result = await authenticateApiKeyRequest({
                request: new Request(BASE, { headers: bearer(signed) }),
                env: receiver.gen,
            });
            expect(result?.user?.id).toBe(
                issuer === receiver ? userId : undefined,
            );
        }
    }
});

test("local Enter and Gen agree on the audience and require a configured environment", async () => {
    const local = { ...env, ENVIRONMENT: "local" };
    const token = await signSessionToken(local, "local-user");
    await expect(
        verifySessionToken(token, { ...env, ENVIRONMENT: "development" }),
    ).resolves.toBe("local-user");
    await expect(
        verifySessionToken(token, { ...env, ENVIRONMENT: undefined }),
    ).rejects.toThrow();
    await expect(
        signSessionToken({ ...env, ENVIRONMENT: "" }, "local-user"),
    ).rejects.toThrow();
});

test("the account API refuses the session cookie", async ({ sessionToken }) => {
    const response = await SELF.fetch(`${BASE}/api/account/profile`, {
        headers: { Cookie: `better-auth.session_token=${sessionToken}` },
    });
    expect(response.status).toBe(401);
});

test("records an Enter denial without a cookie or a synthetic IP when the address is absent", async () => {
    const writeDataPoint = vi.fn();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`${BASE}/api/account/profile?x=private-marker`, {
            headers: { Cookie: "better-auth.session_token=private-marker" },
        }),
        {
            ...env,
            REFUSAL_METRICS: { writeDataPoint },
            REFUSAL_SERVICE: "enter",
        },
        ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(401);
    expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith({
        doubles: [0, 401, 1],
        indexes: ["enter:response:401"],
        blobs: [
            "enter",
            "/api/account/profile",
            "response:401",
            expect.any(String),
            response.headers.get("X-Request-ID"),
            "",
        ],
    });
});

test("only the session cookie can mint a session token", async ({ apiKey }) => {
    const response = await SELF.fetch(`${BASE}/api/session-token`, {
        method: "POST",
        headers: bearer(apiKey),
    });
    expect(response.status).toBe(401);
});

test("another page cannot use the session cookie to change anything", async ({
    sessionToken,
}) => {
    const mint = (headers: Record<string, string>) =>
        SELF.fetch(`${BASE}/api/session-token`, {
            method: "POST",
            headers: {
                Cookie: `better-auth.session_token=${sessionToken}`,
                ...headers,
            },
        });
    // memory.pollinations.ai is the same site as Enter, so the cookie came along.
    expect((await mint({ "Sec-Fetch-Site": "same-site" })).status).toBe(401);
    expect((await mint({ "Sec-Fetch-Site": "cross-site" })).status).toBe(401);
    expect(
        (await mint({ Origin: "https://memory.pollinations.ai" })).status,
    ).toBe(401);
    expect((await mint({ "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await mint({ Origin: BASE })).status).toBe(200);
});

test("session tokens are refused in the query string, expired, forged or for a banned user", {
    timeout: 30000,
}, async ({ sessionToken }) => {
    const token = await mintAccountToken(sessionToken);
    const auth = await authenticateApiKeyRequest({
        request: new Request(BASE, { headers: bearer(token) }),
        env,
    });
    const userId = auth?.user?.id as string;
    expect(userId).toBeTruthy();
    expect(auth?.apiKey).toBeUndefined();

    const profile = (headers: Record<string, string> = {}, query = "") =>
        SELF.fetch(`${BASE}/api/account/profile${query}`, { headers });

    expect((await profile({}, `?key=${token}`)).status).toBe(401);

    const expired = await signSessionToken(
        env,
        userId,
        Math.floor(Date.now() / 1000) - 3600,
    );
    expect((await profile(bearer(expired))).status).toBe(401);

    const forged = await signSessionToken(
        { ...env, BETTER_AUTH_SECRET: "not-the-secret" },
        userId,
    );
    expect((await profile(bearer(forged))).status).toBe(401);

    await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?")
        .bind(userId)
        .run();
    expect((await profile(bearer(token))).status).toBe(403);
});
<<<<<<< HEAD

test("Better Auth drops free-form messages and diagnostic arguments from both sinks", async () => {
    const report = vi.fn();
    const { logger } = await createAuth(env, undefined, report).$context;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    logger.error("callback?code=private-code", new Error("private-cause"), {
        headers: { authorization: "private-token" },
    });
    expect(errors.mock.calls).toEqual([["Better Auth error"]]);
    expect(report.mock.calls).toEqual([["Better Auth error"]]);
});

test("a failed session lookup reports the database category without query details", async ({
    sessionToken,
    mocks,
}) => {
    await mocks.enable("tinybird");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // Its own context, so the error event sent after the response is awaited.
    const ctx = createExecutionContext();
    await env.DB.exec('ALTER TABLE "session" RENAME TO "session_offline"');
    try {
        const response = await worker.fetch(
            new Request(`${BASE}/api/auth/get-session`, {
                headers: {
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
            }),
            env,
            ctx,
        );
        expect(response.status).toBe(500);
        await waitOnExecutionContext(ctx);
    } finally {
        await env.DB.exec('ALTER TABLE "session_offline" RENAME TO "session"');
    }
    const token = decodeURIComponent(sessionToken).split(".")[0];
    const logged = errors.mock.calls.map((args) => format(...args)).join("\n");
    expect(logged).toContain("D1_ERROR");
    expect(logged).not.toContain("no such table: session");
    expect(logged).not.toContain(token);
    // Better Auth answers this 500 itself, so it must reach error_event on
    // its own: the database alert reads it there.
    const events = mocks.tinybird.state.errorEvents;
    expect(events).toMatchObject([
        {
            route_path: "/api/auth/*",
            method: "GET",
            status: 500,
        },
    ]);
    expect(events[0].message).toContain("D1_ERROR");
    expect(JSON.stringify(events)).not.toContain(token);
    expect(events[0]).not.toHaveProperty("request_inputs");
});

test.for([BASE, STAGING_WORKERS.enter])(
    "an existing session without staging access cannot mint a token on %s",
    async (origin, { sessionToken }) => {
        const ctx = createExecutionContext();
        const prefix = origin === BASE ? "" : "__Secure-";
        const response = await worker.fetch(
            new Request(`${origin}/api/session-token`, {
                method: "POST",
                headers: {
                    Cookie: `${prefix}better-auth.session_token=${sessionToken}`,
                    Origin: origin,
                },
            }),
            {
                ...env,
                ENVIRONMENT: "staging",
                BETTER_AUTH_URL: origin,
                STAGING_ALLOWED_GITHUB_IDS: "",
                STAGING_ALLOWED_EMAILS:
                    origin === BASE ? "" : "other@example.com",
            },
            ctx,
        );
        expect(response.status).toBe(403);
        const body = await response.json();
        expect(body).toMatchObject({
            success: false,
            error: { message: "staging is invite-only" },
            status: 403,
        });
        expect(body).not.toHaveProperty("token");
        await waitOnExecutionContext(ctx);
    },
);
=======
>>>>>>> 2c08a53a7c (test(enter): raise the suite test timeout instead of patching one file)
