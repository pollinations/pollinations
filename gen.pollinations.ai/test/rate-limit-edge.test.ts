import {
    createExecutionContext,
    env,
    runInDurableObject,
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

describe("generation authentication admission", () => {
    it("shares the short burst across credentials and refills one lookup at a time", async () => {
        const stub = env.GENERATION_AUTH_ADMISSION.getByName("global");
        await runInDurableObject(stub, (gate) => {
            const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
            try {
                for (let i = 0; i < 300; i++)
                    expect(gate.admit(String(i)).allowed).toBe(true);
                expect(gate.admit("another")).toEqual({
                    allowed: false,
                    retryAfter: 1,
                });
                clock.mockReturnValue(10_010);
                expect(gate.admit("another").allowed).toBe(true);
                expect(gate.admit("later").allowed).toBe(false);
            } finally {
                clock.mockRestore();
            }
        });
    });

    it("leases one eligibility check, recovers a lost reply and ignores a stale result", async () => {
        const stub = env.GENERATION_AUTH_ADMISSION.getByName("global");
        await runInDurableObject(stub, (gate) => {
            const clock = vi.spyOn(Date, "now").mockReturnValue(20_000);
            try {
                for (let i = 0; i < 3; i++)
                    gate.finish("restricted", null, true);
                expect(gate.admit("restricted")).toMatchObject({
                    allowed: false,
                    retryAfter: 5,
                });
                clock.mockReturnValue(24_999);
                gate.finish("restricted", null, true);
                expect(gate.admit("restricted")).toMatchObject({
                    allowed: false,
                    retryAfter: 1,
                });
                clock.mockReturnValue(25_000);
                expect(gate.admit("restricted")).toEqual({
                    allowed: true,
                    probe: 25_000,
                });
                expect(gate.admit("restricted").allowed).toBe(false);
                clock.mockReturnValue(30_000);
                expect(gate.admit("restricted")).toEqual({
                    allowed: true,
                    probe: 30_000,
                });
                gate.finish("restricted", 25_000, false);
                expect(gate.admit("restricted").allowed).toBe(false);
                gate.finish("restricted", 30_000, false);
                expect(gate.admit("restricted")).toEqual({
                    allowed: true,
                    probe: null,
                });
            } finally {
                clock.mockRestore();
            }
        });
    });

    it("returns a retryable 503 before D1 when the global object is unavailable", async () => {
        const ctx = createExecutionContext();
        const object = vi
            .spyOn(env.GENERATION_AUTH_ADMISSION, "getByName")
            .mockImplementation(() => {
                throw new Error("admission unavailable");
            });
        const prepare = vi.spyOn(env.DB, "prepare");
        try {
            const response = await worker.fetch(
                new Request("https://gen.pollinations.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        authorization: "Bearer sk_local_admission_test",
                    },
                }),
                env,
                ctx,
            );
            expect(response.status).toBe(503);
            expect(response.headers.get("Retry-After")).toBe("1");
            expect(prepare).not.toHaveBeenCalled();
            await waitOnExecutionContext(ctx);
        } finally {
            prepare.mockRestore();
            object.mockRestore();
        }
    });

    it("rejects generation before D1 at capacity and still forwards account reads to Enter", async () => {
        const stub = env.GENERATION_AUTH_ADMISSION.getByName("global");
        await runInDurableObject(stub, (gate) => {
            // Keep the budget exhausted while the test changes Worker contexts.
            const clock = vi
                .spyOn(Date, "now")
                .mockReturnValue(Date.now() + 5000);
            try {
                for (let i = 0; i < 300; i++) gate.admit(String(i));
            } finally {
                clock.mockRestore();
            }
        });
        const prepare = vi.spyOn(env.DB, "prepare");
        const ctx = createExecutionContext();
        const headers = { authorization: "Bearer sk_local_admission_test" };
        try {
            for (const route of [
                "/v1/chat/completions",
                "/v1/audio/speech",
                "/alpha/audio/stem-separation",
            ]) {
                const response = await worker.fetch(
                    new Request(`https://gen.pollinations.ai${route}`, {
                        method: "POST",
                        headers,
                    }),
                    env,
                    ctx,
                );
                expect(response.status, route).toBe(429);
                expect(response.headers.get("Retry-After")).toBe("1");
            }
            expect(prepare).not.toHaveBeenCalled();
            const account = await worker.fetch(
                new Request("https://gen.pollinations.ai/account/balance", {
                    headers,
                }),
                env,
                ctx,
            );
            expect(account.status).toBe(200);
            expect(await account.text()).toBe("enter test stub");
            await waitOnExecutionContext(ctx);
        } finally {
            prepare.mockRestore();
        }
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
