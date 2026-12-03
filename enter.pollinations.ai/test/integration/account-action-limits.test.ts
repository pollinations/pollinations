import { createExecutionContext, env } from "cloudflare:test";
import { expect, vi } from "vitest";
import worker from "../../src/index.ts";
import { test } from "../fixtures.ts";

test("account routes share key and IP limits before authentication", async () => {
    const prepare = vi.fn(() => {
        throw new Error("Rejected requests must not reach D1");
    });
    const ip = "192.0.2.1";
    const limit = vi.fn(async ({ key }: { key: string }) => ({
        success: key.startsWith("key:"),
    }));
    const bindings = {
        ...env,
        DB: { prepare } as unknown as D1Database,
        ACCOUNT_RATE_LIMITER: { limit },
    };
    const headers = {
        Authorization: "Bearer sk_example",
        "CF-Connecting-IP": ip,
    };
    const seenKeys = new Set<string>();
    for (const [method, path] of [
        ["GET", "account/key"],
        ["GET", "account/balance"],
        ["GET", "account/profile"],
        ["GET", "account/quests"],
        ["GET", "account/quests/rewards"],
        ["HEAD", "account/usage"],
        ["GET", "account/integrations"],
        ["GET", "account/agents"],
        ["PATCH", "account/keys/example"],
        ["GET", "auth/get-session"],
        ["POST", "session-token/"],
        ["GET", "quests/standings"],
    ]) {
        limit.mockClear();
        const response = await worker.fetch(
            new Request(`http://localhost:3000/api/${path}`, {
                method,
                headers,
            }),
            bindings,
            createExecutionContext(),
        );
        expect(response.status, path).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
        expect(limit.mock.calls).toEqual([
            [{ key: expect.stringMatching(/^key:[a-f0-9]{64}$/) }],
            [{ key: `ip:${ip}` }],
        ]);
        seenKeys.add(limit.mock.calls[0][0].key);
    }
    expect(seenKeys.size).toBe(1);

    limit.mockResolvedValue({ success: false });
    for (const identity of [
        { Authorization: headers.Authorization },
        { "CF-Connecting-IP": ip },
    ] as const) {
        const response = await worker.fetch(
            new Request("http://localhost:3000/api/account/profile", {
                headers: identity,
            }),
            bindings,
            createExecutionContext(),
        );
        expect(response.status).toBe(429);
    }
    expect(prepare).not.toHaveBeenCalled();
});

test("account mutations and the public sync webhook reject bursts before D1", async () => {
    const prepare = vi.fn(() => {
        throw new Error("Rejected requests must not reach D1");
    });
    const limit = vi.fn(async () => ({ success: false }));
    for (const [method, path, headers] of [
        ["PATCH", "/keys/example"],
        ["PATCH", "/keys/example", { Authorization: "Bearer sk_example" }],
        ["DELETE", "/keys/example"],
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
