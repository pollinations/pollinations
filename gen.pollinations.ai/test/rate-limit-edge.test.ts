import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { hashIp } from "@shared/client-ip.ts";
import { requestId } from "@shared/middleware/request-id.ts";
import { rateLimit, recordDenial } from "@shared/rate-limit.ts";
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
    {
        key,
        ip = "203.0.113.7",
        worker,
    }: { key?: string; ip?: string; worker?: string },
) {
    const headers = new Headers({ "CF-Connecting-IP": ip });
    if (worker) headers.set("CF-Worker", worker);
    if (key) headers.set("Authorization", `Bearer ${key}`);
    return app.request("/", { headers }, env);
}

describe("edge rate limit", () => {
    it("gives each Worker owner its own bucket on Cloudflare's shared Workers IP", async () => {
        const env = bindings();
        const ip = "2a06:98c0:3600::103";
        for (let i = 0; i < 5; i++) {
            await send(env, {
                key: `sk_flood_${i}`,
                ip,
                worker: "attacker.workers.dev",
            });
        }
        const flooded = await send(env, {
            key: "sk_flood_5",
            ip,
            worker: "attacker.workers.dev",
        });
        const other = await send(env, {
            key: "sk_ours",
            ip,
            worker: "pollinations.ai",
        });
        expect(flooded.status).toBe(429);
        expect(other.status).toBe(200);
    });

    it("ignores CF-Worker from any other IP", async () => {
        const env = bindings();
        for (let i = 0; i < 5; i++) {
            await send(env, { key: `sk_k${i}`, worker: `w${i}.example` });
        }
        const response = await send(env, {
            key: "sk_k5",
            worker: "w5.example",
        });
        expect(response.status).toBe(429);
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

    it.each([401, 429])(
        "records a final %i without request content or double-counting the limiter",
        async (status) => {
            const writeDataPoint = vi.fn();
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    "https://gen.pollinations.ai/mcp/private-marker?x=private-marker",
                    {
                        method: "POST",
                        headers: {
                            "CF-Connecting-IP": "::ffff:203.0.113.7",
                            "X-Request-ID": "private-marker",
                            "Content-Type": "application/json",
                            Authorization: "Bearer pk_private-marker",
                        },
                        body: JSON.stringify({ prompt: "private-marker" }),
                    },
                ),
                {
                    ...env,
                    EDGE_RATE_LIMITER: limiter(status === 429 ? 0 : 10),
                    REFUSAL_METRICS: { writeDataPoint },
                    REFUSAL_SERVICE: "gen",
                },
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(status);
            const id = response.headers.get("X-Request-ID");
            expect(id).toBeTruthy();
            expect(writeDataPoint).toHaveBeenLastCalledWith({
                doubles: [0, status, 1],
                indexes: [`gen:response:${status}`],
                blobs: [
                    "gen",
                    "/mcp/:serverId",
                    `response:${status}`,
                    expect.any(String),
                    id,
                    await hashIp("203.0.113.7", env.BETTER_AUTH_SECRET),
                ],
            });
            expect(writeDataPoint).toHaveBeenCalledTimes(
                status === 429 ? 2 : 1,
            );
            expect(JSON.stringify(writeDataPoint.mock.calls)).not.toMatch(
                /private-marker|203\.0\.113/,
            );
            if (status === 429)
                expect(response.headers.get("Retry-After")).toBe("10");
        },
    );

    it("skips allowed traffic and preserves a 403 when telemetry fails", async () => {
        const writeDataPoint = vi.fn(() => {
            throw new Error("unavailable");
        });
        const bindings = {
            REFUSAL_METRICS: { writeDataPoint },
            REFUSAL_SERVICE: "gen",
            BETTER_AUTH_SECRET: "test-only",
        };
        const routes = new Hono()
            .use(requestId())
            .use(recordDenial)
            .get("/allowed", (c) => c.text("ok"))
            .get("/forbidden", (c) => c.text("denied", 403));
        expect((await routes.request("/allowed", {}, bindings)).status).toBe(
            200,
        );
        expect(writeDataPoint).not.toHaveBeenCalled();
        expect((await routes.request("/forbidden", {}, bindings)).status).toBe(
            403,
        );
        expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ doubles: [0, 403, 1] }),
        );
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

// A hosted agent run mints a fresh `ag_` run token per run, and its model and
// MCP hops bill to the parent key, so they count against the parent key rather
// than a new bucket per run token.
describe("hosted agent run tokens", () => {
    const secret = "rate-limit-test-secret";
    const runBindings = () => ({ ...bindings(), BETTER_AUTH_SECRET: secret });

    /** A genuinely signed run token, a distinct one per call like the runtime mints. */
    const runToken = (parentKeyId: string) =>
        signAgentRunToken({
            secret,
            parentApiKeyId: parentKeyId,
            parentRequestId: crypto.randomUUID(),
            managedAgentId: "agent-listing-id",
        });

    /** An `ag_` bearer that claims `parentKeyId` but whose signature no secret verifies. */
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
            iat: 1,
            exp: 9999999999,
            iss: "gen.pollinations.ai",
            aud: "pollinations-api",
        })}.forged`;
    }

    it("counts every run against the parent key, not a fresh bucket per run token", async () => {
        const env = runBindings();
        const statuses = [];
        for (let run = 0; run < 4; run++) {
            const key = await runToken("parent-1");
            statuses.push(
                (await send(env, { key, ip: `203.0.113.${run}` })).status,
            );
        }
        // The fourth run for the same parent key is over the key limit (3)...
        expect(statuses).toEqual([200, 200, 200, 429]);
        // ...while another parent key still has its own budget.
        const other = await runToken("parent-2");
        expect((await send(env, { key: other })).status).toBe(200);
    });

    it("limits a forged run token as its own key, not the parent it names", async () => {
        const env = runBindings();
        for (let i = 0; i < 3; i++) {
            const key = forgedToken("parent-1");
            expect(
                (await send(env, { key, ip: `203.0.113.${i}` })).status,
            ).toBe(200);
        }
        // parent-1's genuine runs still have their full budget.
        for (let i = 0; i < 3; i++) {
            const key = await runToken("parent-1");
            expect(
                (await send(env, { key, ip: `198.51.100.${i}` })).status,
            ).toBe(200);
        }
    });

    it("counts run tokens as plain keys without a signing secret", async () => {
        const env = bindings();
        const statuses = [];
        for (let run = 0; run < 4; run++) {
            const key = await runToken("parent-1");
            statuses.push(
                (await send(env, { key, ip: `203.0.113.${run}` })).status,
            );
        }
        expect(statuses).toEqual([200, 200, 200, 200]);
    });
});

describe("/v1/messages edge rate limit", () => {
    const send = async (
        bindings: Partial<CloudflareBindings>,
        body: string,
    ) => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/messages", {
                method: "POST",
                headers: {
                    "CF-Connecting-IP": "203.0.113.7",
                    "Content-Type": "application/json",
                },
                body,
            }),
            { ...env, ENVIRONMENT: "production", ...bindings },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    };

    it("refuses a flood before parsing the body", async () => {
        // Invalid JSON is a 400 once the body is parsed.
        const response = await send({ EDGE_RATE_LIMITER: limiter(0) }, "{");
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("10");
    });

    it("counts each request once, not again for its chat request", async () => {
        const response = await send(
            { EDGE_RATE_LIMITER: limiter(1), EDGE_IP_RATE_LIMITER: limiter(1) },
            JSON.stringify({
                model: "openai",
                max_tokens: 16,
                messages: [{ role: "user", content: "hi" }],
            }),
        );
        // The chat request reaches auth instead of a second count.
        expect(response.status).toBe(401);
    });
});
