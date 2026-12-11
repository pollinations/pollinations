import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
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

    it("records the matched endpoint and colo without caller data, even before auth", async () => {
        const writeDataPoint = vi.fn();
        const bindings = {
            EDGE_RATE_LIMITER: limiter(0),
            REFUSAL_METRICS: { writeDataPoint },
            REFUSAL_SERVICE: "gen",
        };
        const app = new Hono()
            .use(edgeRateLimit)
            .get("/text/:prompt", (c) => c.text("ok"));
        const request = new Request(
            "https://gen.example/text/private-prompt?key=sk_private",
            { cf: { colo: "BER" } },
        );
        expect((await app.fetch(request, bindings)).status).toBe(429);
        expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith({
            doubles: [1],
            indexes: ["gen:EDGE_RATE_LIMITER"],
            blobs: ["gen", "/text/:prompt", "EDGE_RATE_LIMITER", "BER"],
        });

        writeDataPoint.mockImplementationOnce(() => {
            throw new Error("metrics unavailable");
        });
        expect((await app.fetch(request, bindings)).status).toBe(429);
    });

    it("records the first IP refusal even during a burst of key refusals", async ({
        onTestFinished,
    }) => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(20_000);
        const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
        onTestFinished(() => {
            clock.mockRestore();
            random.mockRestore();
        });
        const writeDataPoint = vi.fn();
        const env = {
            EDGE_RATE_LIMITER: limiter(1),
            EDGE_IP_RATE_LIMITER: limiter(1),
            REFUSAL_METRICS: { writeDataPoint },
            REFUSAL_SERVICE: "gen",
        };

        expect((await send(env, { key: "sk_first" })).status).toBe(200);
        for (let i = 0; i < 9; i++) {
            expect((await send(env, { key: "sk_first" })).status).toBe(429);
        }
        expect(writeDataPoint).toHaveBeenCalledTimes(8);
        expect((await send(env, { key: "sk_second" })).status).toBe(429);
        expect(writeDataPoint).toHaveBeenCalledTimes(9);
        expect(writeDataPoint).toHaveBeenLastCalledWith(
            expect.objectContaining({
                indexes: ["gen:EDGE_IP_RATE_LIMITER"],
                doubles: [1],
            }),
        );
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

// Hosted agent runs (gen.pollinations.ai/src/text/agents/) make their model
// and MCP hops as self-fetches to gen carrying a fresh `ag_` run token per
// run, from the Workers egress IP. Those hops bill to the parent key, so they
// must count against the parent key — not a new bucket per run token, and not
// the per-IP bucket every tenant's self-fetches arrive from.
describe("hosted agent run tokens", () => {
    const secret = "rate-limit-test-secret";

    /** A genuinely signed run token for `parentKeyId`, a distinct one per call like the runtime mints. */
    function runToken(parentKeyId: string, callerIp?: string) {
        return signAgentRunToken({
            secret,
            parentApiKeyId: parentKeyId,
            parentRequestId: crypto.randomUUID(),
            ...(callerIp ? { callerIp } : {}),
        });
    }

    /** A JWT-shaped `ag_` bearer whose payload claims `parentKeyId` but whose signature no secret verifies. */
    function forgedToken(parentKeyId: string) {
        const b64url = (value: object) =>
            btoa(JSON.stringify(value))
                .replace(/\+/g, "-")
                .replace(/\//g, "_")
                .replace(/=+$/, "");
        return `ag_${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({
            sub: parentKeyId,
            jti: crypto.randomUUID(),
            parentRequestId: "forged",
            callerIp: "203.0.113.9",
            iat: 1,
            exp: 9999999999,
            iss: "gen.pollinations.ai",
            aud: "pollinations-api",
        })}.forged`;
    }

    function runBindings() {
        return { ...bindings(), BETTER_AUTH_SECRET: secret };
    }

    /** A request with the given bearer and no client IP, like a gen → gen self-fetch. */
    function sendInner(
        env: ReturnType<typeof bindings> & { BETTER_AUTH_SECRET?: string },
        key: string,
        ip?: string,
    ) {
        const headers = new Headers({ Authorization: `Bearer ${key}` });
        if (ip) headers.set("CF-Connecting-IP", ip);
        return app.request("/", { headers }, env);
    }

    it("counts every run's inner hops against the parent key, not a fresh bucket per run token", async () => {
        const env = runBindings();
        const statuses = [];
        for (let run = 0; run < 3; run++) {
            statuses.push(
                (await sendInner(env, await runToken("parent-1"))).status,
            );
        }
        expect(statuses).toEqual([200, 200, 200]);
        // The fourth run for the same parent key is over the key limit (3)...
        const fourth = await sendInner(env, await runToken("parent-1"));
        expect(fourth.status).toBe(429);
        expect(fourth.headers.get("Retry-After")).toBe("10");
        // ...while another parent key still has its own budget.
        expect((await sendInner(env, await runToken("parent-2"))).status).toBe(
            200,
        );
    });

    it("keeps run-token hops without a client IP out of the shared per-IP bucket", async () => {
        const env = runBindings();
        // Five hops for five different parents arrive without a client IP.
        for (let i = 0; i < 5; i++) {
            expect(
                (await sendInner(env, await runToken(`parent-${i}`))).status,
            ).toBe(200);
        }
        // A different tenant's keyed request that also arrives without a client
        // IP must still pass: none of the five hops counted against the IP limit (5).
        expect((await sendInner(env, "sk_victim")).status).toBe(200);
    });

    it("counts a run-token hop against the caller's IP it was minted for, not the egress IP it arrives from", async () => {
        const env = runBindings();
        const caller = "203.0.113.9";
        const egress = "198.51.100.1";
        // Five runs for five parents, all minted for `caller`, all arriving from `egress`.
        for (let i = 0; i < 5; i++) {
            expect(
                (
                    await sendInner(
                        env,
                        await runToken(`parent-${i}`, caller),
                        egress,
                    )
                ).status,
            ).toBe(200);
        }
        // The caller's IP budget (5) is spent by its own runs...
        expect(
            (await sendInner(env, await runToken("parent-9", caller), egress))
                .status,
        ).toBe(429);
        // ...but the shared egress IP's budget is untouched, so another tenant
        // arriving from it still passes.
        expect((await sendInner(env, "sk_victim", egress)).status).toBe(200);
    });

    it("limits a forged run token like any other key instead of the parent it names", async () => {
        const env = runBindings();
        // Three forged tokens all claim parent-1 but verify against no secret:
        // each is its own junk key, so none is refused at parent-1's limit...
        for (let i = 0; i < 3; i++) {
            expect((await sendInner(env, forgedToken("parent-1"))).status).toBe(
                200,
            );
        }
        // ...and parent-1's genuine runs still have their full budget.
        expect((await sendInner(env, await runToken("parent-1"))).status).toBe(
            200,
        );
    });

    it("falls back to the per-key bucket without a signing secret configured", async () => {
        const env = bindings(); // no BETTER_AUTH_SECRET
        const token = await runToken("parent-1");
        const statuses = [];
        for (let i = 0; i < 4; i++) {
            statuses.push((await sendInner(env, token)).status);
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
    });
});
