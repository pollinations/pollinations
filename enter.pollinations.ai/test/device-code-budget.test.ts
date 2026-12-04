import {
    createExecutionContext,
    env,
    evictDurableObject,
    runInDurableObject,
    SELF,
} from "cloudflare:test";
import { expect, vi } from "vitest";
import { DEVICE_CODE_REQUESTS_PER_MINUTE } from "../src/device-code-budget.ts";
import worker from "../src/index.ts";
import { test } from "./fixtures.ts";

const DEVICE = "http://localhost:3000/api/device";

test("new codes share one budget across IPs and an issued code can still complete sign-in", async ({
    pubApiKey,
    sessionToken,
    budgetedApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "github");
    const issued = await SELF.fetch(`${DEVICE}/code`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "192.0.2.1",
        },
        body: JSON.stringify({
            client_id: pubApiKey,
            scope: "generate profile usage keys machines",
        }),
    });
    expect(issued.status).toBe(200);
    const { user_code, device_code } = await issued.json<{
        user_code: string;
        device_code: string;
    }>();

    const burst = await Promise.all(
        Array.from({ length: DEVICE_CODE_REQUESTS_PER_MINUTE }, (_, i) =>
            SELF.fetch(`${DEVICE}/code`, {
                method: "POST",
                headers: { "CF-Connecting-IP": `192.0.2.${2 + (i % 4)}` },
            }),
        ),
    );
    expect(burst.filter((r) => r.status === 200)).toHaveLength(
        DEVICE_CODE_REQUESTS_PER_MINUTE - 1,
    );
    expect(burst.filter((r) => r.status === 429)).toHaveLength(1);

    // Eviction must not reset the budget. A fresh IP with a client_id is
    // rejected before either client validation or insertion can touch D1.
    await evictDurableObject(env.DEVICE_CODE_BUDGET.getByName("global"));
    const prepare = vi.fn();
    const blocked = await worker.fetch(
        new Request(`${DEVICE}/code`, {
            method: "POST",
            headers: { "CF-Connecting-IP": "192.0.2.6" },
            body: JSON.stringify({ client_id: pubApiKey }),
        }),
        { ...env, DB: { prepare } as unknown as D1Database },
        createExecutionContext(),
    );
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(prepare).not.toHaveBeenCalled();

    const approved = await SELF.fetch(`${DEVICE}/approve`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Cookie: `better-auth.session_token=${sessionToken}`,
        },
        body: JSON.stringify({
            userCode: user_code,
            apiKey: budgetedApiKey.key,
            apiKeyId: budgetedApiKey.id,
        }),
    });
    expect(approved.status).toBe(200);
    const token = await SELF.fetch(`${DEVICE}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code, client_id: pubApiKey }),
    });
    expect(token.status).toBe(200);
    expect(await token.json()).toMatchObject({
        access_token: budgetedApiKey.key,
    });
});

test("a slot reopens one minute after admission, even across a minute boundary", async () => {
    const stub = env.DEVICE_CODE_BUDGET.getByName("window-test");
    await runInDurableObject(stub, (budget) => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(59_500);
        try {
            expect(budget.reserve()).toBe(0);
            clock.mockReturnValue(60_500);
            for (let i = 1; i < DEVICE_CODE_REQUESTS_PER_MINUTE; i++)
                expect(budget.reserve()).toBe(0);
            expect(budget.reserve()).toBe(59);
            clock.mockReturnValue(119_499);
            expect(budget.reserve()).toBe(1);
            clock.mockReturnValue(119_500);
            expect(budget.reserve()).toBe(0);
            expect(budget.reserve()).toBe(1);
        } finally {
            clock.mockRestore();
        }
    });
});
