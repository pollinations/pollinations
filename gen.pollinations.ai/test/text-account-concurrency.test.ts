import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { handleError } from "@shared/error.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
import type { CommunityModelRateLimiter } from "../src/durable-objects/CommunityModelRateLimiter.ts";
import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { authFromSnapshot } from "../src/middleware/auth.ts";
import { accountTextConcurrency } from "../src/middleware/text-concurrency.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const pilot = {
    ...env,
    LOCAL_TEXT_CONCURRENCY_FREE: "2",
    LOCAL_TEXT_CONCURRENCY_PAID: "200",
};

function gate() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { wait, open };
}

describe("concurrent text generations per account", () => {
    it.each([
        ["free", 2],
        ["paid", 200],
    ] as const)(
        "shares the configured %s trial limit across keys and isolates other accounts",
        async (plan, max) => {
            const full = gate();
            const finish = gate();
            let active = 0;
            const client = (id: string, key: string) =>
                new Hono<Env>().onError(handleError).get(
                    "/",
                    authFromSnapshot({
                        user: {
                            id,
                            tier: "seed",
                            hasPurchasedPack: plan === "paid",
                        },
                        apiKey: { id: key },
                    }),
                    accountTextConcurrency,
                    async (c) => {
                        if (c.req.query("hold")) {
                            if (++active === max) full.open();
                            await finish.wait;
                        }
                        return c.text("done");
                    },
                );
            const owner = crypto.randomUUID();
            const clients = [client(owner, "key-a"), client(owner, "key-b")];
            const third = client(owner, "third-key");
            const other = client(crypto.randomUUID(), "other-key");
            const held = Array.from({ length: max }, (_, i) =>
                clients[i % 2].request("/?hold=1", {}, pilot),
            );
            try {
                await full.wait;
                const busy = await third.request("/", {}, pilot);
                expect(busy.status).toBe(429);
                expect(busy.headers.get("Retry-After")).toBe("1");
                expect(await busy.text()).toContain(
                    `limit of ${max} simultaneous text generations`,
                );
                expect((await other.request("/", {}, pilot)).status).toBe(200);
            } finally {
                finish.open();
            }
            expect((await Promise.all(held)).every((r) => r.ok)).toBe(true);
            expect((await third.request("/", {}, pilot)).status).toBe(200);
        },
    );

    it("replays the account 429 through streamed, detached and adapted text endpoints", async () => {
        using _fetch = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async () => Response.json({ data: [] }));
        const caller = await createTestApiKey({ user: { packBalance: 10 } });
        await env.DB.prepare(
            "UPDATE user SET has_purchased_pack = 1 WHERE id = ?",
        )
            .bind(caller.userId)
            .run();
        const account = env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
            `text-concurrency:${caller.userId}`,
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        using held = await account.acquireTextSlot(1);
        expect(held).not.toBeNull();
        const bindings = withInlineGenerationCoordinator({
            ...pilot,
            LOCAL_TEXT_CONCURRENCY_PAID: "1",
        } as CloudflareBindings);
        const model = "openai/gpt-5.4-nano";
        const messages = [{ role: "user", content: "hello" }];
        const cases: [string, object?][] = [
            ["/v1/chat/completions", { model, messages }],
            ["/v1/chat/completions", { model, messages, stream: true }],
            ["/v1/messages", { model, messages, max_tokens: 16 }],
            ["/v1/responses", { model, input: "hello" }],
            ["/text", { model, messages }],
            [`/text/hello?model=${model}&stream=true`],
            [
                "/alpha/decisions",
                {
                    model: "typesafe/jev-1.14",
                    state: "hello",
                    questions: {
                        ok: {
                            type: "noul",
                            instructions: "Is this a greeting?",
                        },
                    },
                },
            ],
        ];
        for (const [path, body] of cases) {
            const ctx = createExecutionContext();
            const request = new Request(`https://gen.test${path}`, {
                headers: {
                    authorization: `Bearer ${caller.key}`,
                    "content-type": "application/json",
                },
                ...(body && { method: "POST", body: JSON.stringify(body) }),
            });
            const response = await worker.fetch(request, bindings, ctx);
            const error = await response.text();
            await waitOnExecutionContext(ctx);
            expect(response.status, `${path} ${error}`).toBe(429);
            expect(response.headers.get("Retry-After"), path).toBe("1");
            expect(error, path).toContain(
                "limit of 1 simultaneous text generation",
            );
        }
    });

    it("recovers a slot when the request drops its RPC lease before normal release", async () => {
        const account = env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
            crypto.randomUUID(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        const abandoned = await account.acquireTextSlot(1);
        if (!abandoned) throw new Error("Expected a slot");
        expect(await account.acquireTextSlot(1)).toBeNull();
        abandoned[Symbol.dispose]();
        await vi.waitFor(async () => {
            using replacement = await account.acquireTextSlot(1);
            expect(replacement).not.toBeNull();
        });
    });

    it("frees a slot when the downstream handler throws", async () => {
        const app = new Hono<Env>()
            .use(
                authFromSnapshot({
                    user: { id: crypto.randomUUID(), tier: "seed" },
                }),
            )
            .use(accountTextConcurrency)
            .get("/failure", () => {
                throw new HTTPException(502);
            })
            .get("/success", (c) => c.text("ok"));
        const bindings = { ...pilot, LOCAL_TEXT_CONCURRENCY_FREE: "1" };
        expect((await app.request("/failure", {}, bindings)).status).toBe(502);
        expect((await app.request("/success", {}, bindings)).status).toBe(200);
    });

    it.each([
        ["development", undefined],
        ["test", undefined],
        ["staging", "1"],
        ["production", "1"],
    ] as const)(
        "skips the coordinator in %s with a configured limit of %s",
        async (environment, limit) => {
            const app = new Hono<Env>()
                .use(accountTextConcurrency)
                .get("/", (c) => c.text("ok"));
            expect(
                (
                    await app.request(
                        "/",
                        {},
                        {
                            ENVIRONMENT: environment,
                            LOCAL_TEXT_CONCURRENCY_FREE: limit,
                        },
                    )
                ).status,
            ).toBe(200);
        },
    );
});
