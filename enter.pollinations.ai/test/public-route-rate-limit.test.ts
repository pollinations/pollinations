import { createExecutionContext, env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import worker from "../src/index.ts";

const BASE = "http://localhost:3000";

/** Fixed-window fake of a Cloudflare rate-limit binding, keyed like the real one. */
function fakeLimiter(limit: number, periodMs: number) {
    const buckets = new Map<string, { count: number; resetAt: number }>();
    return {
        buckets,
        limit: async ({ key }: { key: string }) => {
            const now = Date.now();
            const bucket = buckets.get(key);
            if (!bucket || bucket.resetAt <= now) {
                buckets.set(key, { count: 1, resetAt: now + periodMs });
                return { success: true };
            }
            bucket.count += 1;
            return { success: bucket.count <= limit };
        },
    };
}

/** A public route request as a client at `ip` would send it. */
function publicRouteRequest(ip: string) {
    return new Request(`${BASE}/api/auth/sign-in/social`, {
        method: "POST",
        headers: {
            "CF-Connecting-IP": ip,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "github" }),
    });
}

test("one address cannot lock every user out of a public route", async () => {
    const prepare = vi.fn();
    // Production shapes: the route's total cap and the per-address edge cap.
    const routeTotal = fakeLimiter(300, 60_000);
    const perAddress = fakeLimiter(120, 60_000);
    const edge = fakeLimiter(600, 10_000);
    const bindings = {
        ...env,
        DB: { prepare } as unknown as D1Database,
        PUBLIC_ROUTE_RATE_LIMITER: routeTotal,
        PUBLIC_ROUTE_IP_RATE_LIMITER: perAddress,
        EDGE_RATE_LIMITER: edge,
    };
    const attacker = "203.0.113.7";
    const victim = "198.51.100.42";
    const send = (ip: string) =>
        worker.fetch(
            publicRouteRequest(ip),
            bindings,
            createExecutionContext(),
        );

    let attackerStatus = 0;
    for (let i = 0; i < 300; i++) {
        const response = await send(attacker);
        attackerStatus = response.status;
    }
    const victimStatus = (await send(victim)).status;

    // The address is cut off at its own cap, so its flood never fills the
    // route's total bucket, and the next user is served.
    expect(victimStatus).not.toBe(429);
    expect(attackerStatus).toBe(429);
});

test("the per-address cap refuses before the route total is consulted", async () => {
    const prepare = vi.fn();
    const routeTotal = fakeLimiter(300, 60_000);
    const routeTotalSpy = vi.spyOn(routeTotal, "limit");
    const perAddress = { limit: vi.fn(async () => ({ success: false })) };
    const response = await worker.fetch(
        publicRouteRequest("203.0.113.7"),
        {
            ...env,
            DB: { prepare } as unknown as D1Database,
            PUBLIC_ROUTE_RATE_LIMITER: routeTotal,
            PUBLIC_ROUTE_IP_RATE_LIMITER: perAddress,
        },
        createExecutionContext(),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(perAddress.limit).toHaveBeenCalledWith({
        key: "/api/auth/sign-in/social|ip:203.0.113.7",
    });
    expect(routeTotalSpy).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
});

test("a request without a client address skips the per-address cap", async () => {
    const prepare = vi.fn();
    const routeTotal = fakeLimiter(300, 60_000);
    const routeTotalSpy = vi.spyOn(routeTotal, "limit");
    const perAddress = { limit: vi.fn(async () => ({ success: false })) };
    const response = await worker.fetch(
        new Request(`${BASE}/api/app-lookup?client_id=pk_example`),
        {
            ...env,
            DB: { prepare } as unknown as D1Database,
            PUBLIC_ROUTE_RATE_LIMITER: routeTotal,
            PUBLIC_ROUTE_IP_RATE_LIMITER: perAddress,
        },
        createExecutionContext(),
    );

    // No CF-Connecting-IP means an internal call (gen's), not a visitor.
    expect(perAddress.limit).not.toHaveBeenCalled();
    expect(routeTotalSpy).toHaveBeenCalledWith({ key: "/api/app-lookup" });
    expect(response.status).not.toBe(429);
});
