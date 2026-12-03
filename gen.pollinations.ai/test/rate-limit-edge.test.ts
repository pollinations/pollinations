import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { rateLimit } from "@shared/rate-limit.ts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import worker from "../src/index.ts";

/** Counts calls per key within one window, like the Cloudflare binding. */
function limiter(limit: number): RateLimit {
    const counts = new Map<string, number>();
    return {
        async limit({ key }) {
            const count = (counts.get(key) ?? 0) + 1;
            counts.set(key, count);
            return { success: count <= limit };
        },
    };
}

// Small stand-ins for wrangler's 600 per key and 1,000 per IP.
function bindings() {
    return {
        EDGE_RATE_LIMITER: limiter(3),
        EDGE_IP_RATE_LIMITER: limiter(5),
    };
}

const app = new Hono().use(edgeRateLimit).get("/", (c) => c.text("ok"));

function send(
    env: ReturnType<typeof bindings>,
    { key, ip = "203.0.113.7" }: { key?: string; ip?: string },
) {
    const headers = new Headers({ "CF-Connecting-IP": ip });
    if (key) headers.set("Authorization", `Bearer ${key}`);
    return app.request("/", { headers }, env);
}

describe("edge rate limit", () => {
    it("pauses generation and account ingress before D1 while serving CORS and public pages", async () => {
        await env.GENERATION_CONTROL.put("generation-paused", "");
        const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
        const prepare = vi.spyOn(env.DB, "prepare");
        const send = async (path: string, method: string) => {
            const ctx = createExecutionContext();
            const res = await worker.fetch(
                new Request(`https://gen.pollinations.ai${path}`, {
                    method,
                    headers: {
                        Origin: "https://enter.pollinations.ai",
                        "Content-Type": "application/json",
                    },
                    ...(method === "POST" && { body: "{}" }),
                }),
                env,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            return res;
        };
        try {
            for (const [path, method] of [
                ["/v1/chat/completions", "POST"],
                ["/v1/messages", "POST"],
                ["/image/a-flower", "GET"],
                ["/v1/audio/speech", "POST"],
                ["/alpha/audio/stem-separation", "POST"],
                ["/realtime", "GET"],
                ["/account/balance", "GET"],
            ]) {
                const res = await send(path, method);
                expect(res.status, path).toBe(503);
                expect(res.headers.get("access-control-allow-origin")).toBe(
                    "*",
                );
                expect(res.headers.get("cache-control")).toContain("no-store");
                if (path === "/v1/messages")
                    expect((await res.json<{ type: string }>()).type).toBe(
                        "error",
                    );
            }
            expect((await send("/v1/chat/completions", "OPTIONS")).status).toBe(
                204,
            );
            expect((await send("/robots.txt", "GET")).status).toBe(200);
            expect(prepare).not.toHaveBeenCalled();
        } finally {
            prepare.mockRestore();
            now.mockRestore();
            await env.GENERATION_CONTROL.delete("generation-paused");
        }
    });

    it("limits sandbox port hosts before any D1 or provider lookup", async () => {
        const prepare = vi.spyOn(env.DB, "prepare").mockImplementation(() => {
            throw new Error("Sandbox lookup ran before the edge limit");
        });
        const ctx = createExecutionContext();
        const portBindings = {
            ...env,
            ENVIRONMENT: "production" as const,
            SANDBOX_DOMAIN: "pollinations.app",
            EDGE_RATE_LIMITER: limiter(0),
        };
        try {
            const response = await worker.fetch(
                new Request("https://8080-limitprobe.pollinations.app/", {
                    headers: { "CF-Connecting-IP": "203.0.113.7" },
                }),
                portBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(429);
            expect(response.headers.get("Retry-After")).toBe("10");
            expect(prepare).not.toHaveBeenCalled();
        } finally {
            prepare.mockRestore();
        }
    });

    it("caps rotating keys from one IP at the IP limit", async () => {
        const env = bindings();
        const statuses = [];
        for (let i = 0; i < 6; i++) {
            statuses.push((await send(env, { key: `sk_fake${i}` })).status);
        }
        expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);

        const blocked = await send(env, { key: "sk_fake6" });
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get("Retry-After")).toBe("10");
        expect(
            (await send(env, { key: "sk_fake7", ip: "198.51.100.1" })).status,
        ).toBe(200);
    });

    it("caps one key at its own limit across IPs", async () => {
        const env = bindings();
        const statuses = [];
        for (let i = 0; i < 4; i++) {
            const ip = `198.51.100.${i}`;
            statuses.push((await send(env, { key: "sk_one", ip })).status);
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
    });

    it("caps requests without a key per IP at the key limit", async () => {
        const env = bindings();
        const statuses = [];
        for (let i = 0; i < 4; i++) {
            statuses.push((await send(env, {})).status);
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
        expect((await send(env, { ip: "198.51.100.1" })).status).toBe(200);
    });
});

// Enter's limiter: keys only, plus unkeyed requests that carry a client IP.
const enterApp = new Hono()
    .use(rateLimit({ byIp: false }))
    .get("/", (c) => c.text("ok"));

describe("enter rate limit", () => {
    it("caps requests without a key per client IP", async () => {
        const env = bindings();
        const statuses = [];
        for (let i = 0; i < 4; i++) {
            const headers = { "CF-Connecting-IP": "203.0.113.7" };
            statuses.push(
                (await enterApp.request("/", { headers }, env)).status,
            );
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
    });

    it("caps rotating made-up keys from one client IP", async () => {
        const env = bindings();
        const statuses = [];
        for (let i = 0; i < 4; i++) {
            const headers = {
                "CF-Connecting-IP": "203.0.113.7",
                Authorization: `Bearer sk_fake${i}`,
            };
            statuses.push(
                (await enterApp.request("/", { headers }, env)).status,
            );
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
    });

    it("leaves internal calls without a client IP alone", async () => {
        const env = bindings();
        const statuses = [];
        for (let i = 0; i < 5; i++) {
            const headers = { Authorization: `Bearer sk_internal${i}` };
            statuses.push((await enterApp.request("/", {}, env)).status);
            statuses.push(
                (await enterApp.request("/", { headers }, env)).status,
            );
        }
        expect(statuses).toEqual(Array(10).fill(200));
    });
});
