import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { bytesToHex } from "@shared/client-ip.ts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import type { CommunityModelRateLimiter } from "../src/durable-objects/CommunityModelRateLimiter.ts";
import worker from "../src/index.ts";
import { textAdmission } from "../src/middleware/text-admission.ts";

const pilotEnv = { ...env, LOCAL_TEXT_BURST_LIMITS: "true" };
const encoder = new TextEncoder();
const largeBody = "a".repeat(128 * 1024);

function chunked(text: string) {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(text));
            controller.close();
        },
    });
}

// Spend the test source's allowance directly, without sending a burst.
async function spendLargeAllowance(source: string) {
    const id = await crypto.subtle.digest("SHA-256", encoder.encode(source));
    const stub = env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
        `text-ingress:large:${bytesToHex(id)}`,
    ) as DurableObjectStub<CommunityModelRateLimiter>;
    expect(await stub.check(64, 64)).toEqual({ allowed: true });
}

describe("text admission", () => {
    it.each([
        ["development", undefined],
        ["test", "false"],
        ["staging", "true"],
        ["production", "true"],
    ] as const)(
        "keeps the local ingress pilot disabled in %s with opt-in %s",
        async (environment, optIn) => {
            const app = new Hono<Env>().post("/", textAdmission, (c) =>
                c.text("ok"),
            );
            const result = await app.request(
                "/",
                {
                    method: "POST",
                    headers: {
                        Authorization: "Bearer sk_pilot",
                        "Content-Length": String(largeBody.length),
                    },
                    body: largeBody,
                },
                {
                    ...env,
                    ENVIRONMENT: environment,
                    LOCAL_TEXT_BURST_LIMITS: optIn,
                    COMMUNITY_MODEL_RATE_LIMITER: undefined,
                },
            );
            expect(result.status).toBe(200);
            expect(await result.text()).toBe("ok");
        },
    );

    it("charges request weight and leaves remaining capacity after a refusal", async () => {
        const ns = env.COMMUNITY_MODEL_RATE_LIMITER;
        const stub = ns.get(
            ns.newUniqueId(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        expect(await stub.check(10, 9)).toEqual({ allowed: true });
        const denied = await stub.check(10, 4);
        expect(denied).toMatchObject({
            allowed: false,
            retryAfterSeconds: expect.any(Number),
        });
        if (!denied.allowed)
            expect(denied.retryAfterSeconds).toBeGreaterThan(1);
        expect(await stub.check(10)).toEqual({ allowed: true });
    });

    it.each([
        {
            path: "/v1/chat/completions",
            source: "ip:192.0.2.4",
            ips: ["192.0.2.4", "192.0.2.4"],
            keys: ["sk_test_first", "sk_test_second"],
        },
        {
            path: "/v1/messages",
            source: "key:sk_test_shared",
            ips: ["192.0.2.5", "192.0.2.6"],
            keys: ["sk_test_shared", "sk_test_shared"],
        },
    ])(
        "returns a retry delay before D1 for an exhausted source on $path",
        async ({ path, source, ips, keys }) => {
            await spendLargeAllowance(source);
            const prepare = vi.spyOn(env.DB, "prepare");
            try {
                for (const [i, ip] of ips.entries()) {
                    const ctx = createExecutionContext();
                    const response = await worker.fetch(
                        new Request(`https://gen.test${path}`, {
                            method: "POST",
                            headers: {
                                "CF-Connecting-IP": ip,
                                "Authorization": `Bearer ${keys[i]}`,
                                "Content-Type": "application/json",
                            },
                            body: chunked(largeBody),
                        }),
                        pilotEnv,
                        ctx,
                    );
                    await waitOnExecutionContext(ctx);
                    expect(response.status).toBe(429);
                    expect(
                        Number(response.headers.get("Retry-After")),
                    ).toBeGreaterThan(0);
                    if (path === "/v1/messages")
                        await expect(response.json()).resolves.toMatchObject({
                            type: "error",
                            error: { type: "rate_limit_error" },
                        });
                }
                expect(prepare).not.toHaveBeenCalled();
            } finally {
                prepare.mockRestore();
            }
        },
    );

    it("keeps the downstream body readable after sizing an unframed request", async () => {
        const app = new Hono<Env>().post("/", textAdmission, async (c) =>
            c.text(await c.req.text()),
        );
        for (const body of ["hello", largeBody]) {
            const result = await app.request(
                "/",
                { method: "POST", body: chunked(body) },
                pilotEnv,
            );
            expect(result.status).toBe(200);
            expect(await result.text()).toBe(body);
        }
    });

    it("holds capacity until an SSE response is cancelled and continues serving small requests", async () => {
        let wasCancelled = false;
        const app = new Hono<Env>()
            .post("/stream", textAdmission, (c) =>
                c.body(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(encoder.encode("data: ok\n\n"));
                        },
                        cancel() {
                            wasCancelled = true;
                        },
                    }),
                    200,
                    { "Content-Type": "text/event-stream" },
                ),
            )
            .post("/v1/messages", textAdmission, (c) => c.text("ok"));
        const ctx = createExecutionContext();
        const stream = await app.request(
            "/stream",
            { method: "POST", body: chunked(largeBody) },
            pilotEnv,
            ctx,
        );
        expect(stream.status).toBe(200);
        try {
            const busy = await app.request(
                "/v1/messages",
                {
                    method: "POST",
                    body: largeBody,
                    headers: { "Content-Length": String(largeBody.length) },
                },
                pilotEnv,
            );
            expect(busy.status).toBe(503);
            expect(Number(busy.headers.get("Retry-After"))).toBeGreaterThan(0);
            const small = await app.request(
                "/v1/messages",
                {
                    method: "POST",
                    body: "ok",
                    headers: { "Content-Length": "2" },
                },
                pilotEnv,
            );
            expect(await small.text()).toBe("ok");
            const unframedSmall = await app.request(
                "/v1/messages",
                {
                    method: "POST",
                    body: chunked("hello"),
                },
                pilotEnv,
            );
            expect(unframedSmall.status).toBe(200);
        } finally {
            await stream.body?.cancel();
            await waitOnExecutionContext(ctx);
        }
        expect(wasCancelled).toBe(true);
        const next = await app.request(
            "/v1/messages",
            { method: "POST", body: chunked(largeBody) },
            pilotEnv,
        );
        expect(await next.text()).toBe("ok");
    });
});
