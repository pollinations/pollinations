import { clientBucket, getRealClientIp } from "@shared/client-ip.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import type { Context } from "hono";
import { describe, expect, it } from "vitest";

// Minimal Context stub: public-origin/client-ip only read c.req.url and headers.
function mockContext(url: string, headers: Record<string, string>): Context {
    const lower: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
    return {
        req: {
            url,
            header: (name: string) => lower[name.toLowerCase()],
        },
    } as unknown as Context;
}

describe("client IP and public origin", () => {
    // No edge hop sits in front of the Workers, so forwarding headers can
    // only come from the caller (#17462).
    it("ignores client-sent forwarding headers", () => {
        const spoofed = mockContext("https://staging.gen.pollinations.ai/x", {
            "x-forwarded-host": "gen.pollinations.ai",
            "x-original-client-ip": "9.9.9.9",
            "cf-connecting-ip": "203.0.113.42",
        });
        expect(getRealClientIp(spoofed)).toBe("203.0.113.42");
        expect(getPublicOrigin(spoofed)).toBe(
            "https://staging.gen.pollinations.ai",
        );
    });

    it("returns unknown without CF-Connecting-IP", () => {
        const local = mockContext("http://localhost:8788/x", {});
        expect(getRealClientIp(local)).toBe("unknown");
    });

    it("counts an IPv6 client by its /64 and other Workers by their domain", () => {
        const bucket = (ip: string, worker?: string) =>
            clientBucket(
                new Headers({
                    "cf-connecting-ip": ip,
                    ...(worker && { "cf-worker": worker }),
                }),
            );
        expect(bucket("2001:db8:1:2::1")).toBe(bucket("2001:db8:1:2:a:b:c:d"));
        expect(bucket("2001:db8:1:2::1")).not.toBe(bucket("2001:db8:1:3::1"));
        expect(bucket("203.0.113.42")).toBe("203.0.113.42");
        expect(bucket("::ffff:203.0.113.42")).toBe("203.0.113.42");
        expect(bucket("2a06:98c0:3600::103", "one.example")).toBe(
            "worker:one.example",
        );
        expect(clientBucket(new Headers())).toBeNull();
    });
});
