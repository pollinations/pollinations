import { createExecutionContext, env } from "cloudflare:test";
import { defaultKeyHasher } from "@better-auth/api-key";
import { signSessionToken } from "@shared/auth/session-token.ts";
import { expect, vi } from "vitest";
import worker from "../../src/index.ts";
import { test } from "../fixtures.ts";

test("200 accounts can each read from one app IP while one account's keys share its allowance", async ({
    apiKey,
    restrictedApiKey,
    accountToken,
    sessionToken,
}) => {
    const owner = await env.DB.prepare("SELECT id FROM user").first<string>(
        "id",
    );
    const limit = vi.fn(async ({ key }: { key: string }) => ({
        success: key !== owner,
    }));
    const bindings = { ...env, ACCOUNT_RATE_LIMITER: { limit } };
    const read = (token: string, path = "account/profile") =>
        worker.fetch(
            new Request(`http://localhost:3000/api/${path}`, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    "CF-Connecting-IP": "192.0.2.1",
                },
            }),
            bindings,
            createExecutionContext(),
        );
    for (const [token, path] of [
        [apiKey, "account/balance"],
        [restrictedApiKey, "account/integrations"],
        [accountToken, "account/quests"],
    ]) {
        const response = await read(token, path);
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
    }
    for (const [method, path] of [
        ["POST", "session-token"],
        ["GET", "quests/standings"],
    ]) {
        const response = await worker.fetch(
            new Request(`http://localhost:3000/api/${path}`, {
                method,
                headers: {
                    Cookie: `better-auth.session_token=${sessionToken}`,
                },
            }),
            bindings,
            createExecutionContext(),
        );
        expect(response.status).toBe(429);
    }
    expect(limit.mock.calls).toEqual(Array(5).fill([{ key: owner }]));
    limit.mockClear();

    const accounts = Array.from({ length: 200 }, (_, i) => `reader-${i}`);
    const rows = await Promise.all(
        accounts.map(async (id) => [
            env.DB.prepare(
                "INSERT INTO user (id, name, email) VALUES (?, ?, ?)",
            ).bind(id, id, `${id}@example.test`),
            env.DB.prepare(
                "INSERT INTO apikey (id, key, user_id, created_at, updated_at) VALUES (?, ?, ?, unixepoch(), unixepoch())",
            ).bind(id, await defaultKeyHasher(`sk_${id}`), id),
        ]),
    );
    await env.DB.batch(rows.flat());
    const responses = await Promise.all(accounts.map((id) => read(`sk_${id}`)));
    expect(responses.map((r) => r.status)).toEqual(Array(200).fill(200));
    expect(limit.mock.calls.map(([{ key }]) => key).sort()).toEqual(
        accounts.sort(),
    );
});

test("account mutations reject bursts before D1", async () => {
    const prepare = vi.fn(() => {
        throw new Error("Rejected requests must not reach D1");
    });
    const limit = vi.fn(async () => ({ success: false }));
    for (const [method, path, headers] of [
        ["POST", "/keys", { Authorization: "Bearer sk_example" }],
        ["PATCH", "/keys/example"],
        ["PATCH", "/keys/example", { Authorization: "Bearer sk_example" }],
        ["DELETE", "/keys/example"],
        ["POST", "/keys/example/rotate"],
        [
            "POST",
            "/keys/example/rotate",
            { Authorization: "Bearer sk_example" },
        ],
        ["PATCH", "/agents/example"],
        ["POST", "/my-models/example/update"],
        ["POST", "/quests/check"],
        ["POST", "/my-models/models"],
        ["POST", "/my-models/test"],
        ["POST", "/my-models/example/test"],
        ["POST", "/my-models"],
        ["POST", "/my-models/endpoint-agents"],
        ["POST", "/agents"],
        ["POST", "/agents/example/sync"],
        [
            "POST",
            "/agents/example/sync",
            { Authorization: "Bearer sk_example" },
        ],
        ["POST", "/sites/example/upload"],
        ["PUT", "/sites/example"],
        ["DELETE", "/sites/example"],
        ["DELETE", "/agents/example"],
        ["DELETE", "/my-models/example"],
    ] as const) {
        const response = await worker.fetch(
            new Request(`http://localhost:3000/api/account${path}`, {
                method,
                headers: headers ?? { "CF-Connecting-IP": "192.0.2.1" },
            }),
            {
                ...env,
                DB: { prepare } as unknown as D1Database,
                ACTION_RATE_LIMITER: { limit },
            },
            createExecutionContext(),
        );
        expect(response.status, `${method} ${path}`).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
    }
    expect(prepare).not.toHaveBeenCalled();
});

test("fallback candidates, which read every listing, have their own allowance", async ({
    accountToken,
}) => {
    const owner = await env.DB.prepare("SELECT id FROM user").first<string>(
        "id",
    );
    const limit = vi.fn(async () => ({ success: false }));
    const response = await worker.fetch(
        new Request(
            "http://localhost:3000/api/account/my-models/example/fallback-candidates",
            { headers: { Authorization: `Bearer ${accountToken}` } },
        ),
        { ...env, ACTION_RATE_LIMITER: { limit } },
        createExecutionContext(),
    );
    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({
        key: `community-fallback-candidates:user:${owner}`,
    });
});

test("a session token over its account allowance is refused before D1", async () => {
    const prepare = vi.fn(() => {
        throw new Error("Rejected requests must not reach D1");
    });
    const limit = vi.fn(async () => ({ success: false }));
    const token = await signSessionToken(env, "flooding-account");
    for (const path of ["profile", "integrations"]) {
        const response = await worker.fetch(
            new Request(`http://localhost:3000/api/account/${path}`, {
                headers: { Authorization: `Bearer ${token}` },
            }),
            {
                ...env,
                DB: { prepare } as unknown as D1Database,
                ACCOUNT_RATE_LIMITER: { limit },
            },
            createExecutionContext(),
        );
        expect(response.status, path).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
    }
    expect(limit.mock.calls).toEqual(
        Array(2).fill([{ key: "flooding-account" }]),
    );
    expect(prepare).not.toHaveBeenCalled();
});

test("another deployment's token cannot spend the account rate limit", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const token = await signSessionToken(
        { ...env, ENVIRONMENT: "staging" },
        "other-account",
    );
    const response = await worker.fetch(
        new Request("http://localhost:3000/api/account/profile", {
            headers: { Authorization: `Bearer ${token}` },
        }),
        { ...env, ACCOUNT_RATE_LIMITER: { limit } },
        createExecutionContext(),
    );
    expect(response.status).toBe(401);
    expect(limit).not.toHaveBeenCalled();
});

test("an admitted session token spends one slot of its account's allowance", async ({
    accountToken,
}) => {
    const owner = await env.DB.prepare("SELECT id FROM user").first<string>(
        "id",
    );
    const limit = vi.fn(async () => ({ success: true }));
    const response = await worker.fetch(
        new Request("http://localhost:3000/api/account/profile", {
            headers: { Authorization: `Bearer ${accountToken}` },
        }),
        { ...env, ACCOUNT_RATE_LIMITER: { limit } },
        createExecutionContext(),
    );
    expect(response.status).toBe(200);
    expect(limit.mock.calls).toEqual([[{ key: owner }]]);
});

test("without a signing secret a session token never spends an account's allowance", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const token = await signSessionToken(
        { ...env, BETTER_AUTH_SECRET: String(undefined) },
        "someone-else",
    );
    await worker.fetch(
        new Request("http://localhost:3000/api/account/profile", {
            headers: { Authorization: `Bearer ${token}` },
        }),
        {
            ...env,
            BETTER_AUTH_SECRET: undefined as unknown as string,
            ACCOUNT_RATE_LIMITER: { limit },
        },
        createExecutionContext(),
    );
    expect(limit).not.toHaveBeenCalled();
});

test("site deployment also checks the authenticated account before creating a site", async ({
    accountToken,
    apiKey,
}) => {
    const limit = vi.fn(async ({ key }: { key: string }) => ({
        success: !key.startsWith("site-publish:user:"),
    }));
    const publish = (token: string) =>
        worker.fetch(
            new Request("http://localhost:3000/api/account/sites/example", {
                method: "PUT",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    files: [{ file: "index.html", data: "Hello" }],
                }),
            }),
            { ...env, ACTION_RATE_LIMITER: { limit } },
            createExecutionContext(),
        );
    expect((await publish(apiKey)).status).toBe(403);
    expect(limit).not.toHaveBeenCalledWith({
        key: expect.stringMatching(/^site-publish:user:/),
    });
    const response = await publish(accountToken);
    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({
        key: expect.stringMatching(/^site-publish:user:.+/),
    });
    expect(
        await env.DB.prepare("SELECT name FROM site WHERE name = ?")
            .bind("example")
            .first(),
    ).toBeNull();
});
