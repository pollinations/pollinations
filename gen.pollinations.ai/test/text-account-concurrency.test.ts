import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import {
    createBalanceCheckResult,
    getUserBalance,
} from "@shared/billing/balance.ts";
import { getPaidWalletAvailability } from "@shared/billing/paid-holds.ts";
import { handleError } from "@shared/error.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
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
    LOCAL_TEXT_CONCURRENCY_QUEST: "2",
    LOCAL_TEXT_CONCURRENCY_TOTAL: "200",
};

function gate() {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { wait, open };
}

// Use the same auth and balance snapshots as a detached execution. The
// handler exposes the settlement pin that billing sees after admission.
function client(
    userId: string,
    key: string,
    textFunding: { quest: boolean; paid: boolean },
    {
        optIn = false,
        questKey = false,
        onHold,
    }: {
        optIn?: boolean;
        questKey?: boolean;
        onHold?: () => Promise<void>;
    } = {},
) {
    return new Hono<Env>()
        .onError(handleError)
        .use(
            authFromSnapshot({
                user: { id: userId, tier: "seed", allowPaidOverflow: optIn },
                apiKey: { id: key, questPollenOnly: questKey },
            }),
        )
        .use(async (c, next) => {
            c.set("balance", {
                getBalance: async () => {
                    throw new Error("Admission must reuse preflight");
                },
                balanceCheckResult: {
                    ...createBalanceCheckResult({
                        tierBalance: 10,
                        packBalance: 10,
                    }),
                    textFunding,
                },
            });
            await next();
        })
        .get("/", accountTextConcurrency, async (c) => {
            if (c.req.query("hold")) await onHold?.();
            if (c.req.query("fail")) throw new HTTPException(502);
            return c.text(c.var.fundingBucket ?? "normal");
        });
}

describe("concurrent text generations per account", () => {
    it.each([
        ["Quest", 2],
        ["Paid", 200],
    ] as const)(
        "shares the %s concurrency limit across keys and isolates other accounts",
        async (wallet, max) => {
            const full = gate();
            const finish = gate();
            let active = 0;
            const textFunding = {
                quest: wallet === "Quest",
                paid: wallet === "Paid",
            };
            const onHold = async () => {
                if (++active === max) full.open();
                await finish.wait;
            };
            const owner = crypto.randomUUID();
            const clients = [
                client(owner, "key-a", textFunding, { onHold }),
                client(owner, "key-b", textFunding, { onHold }),
            ];
            const third = client(owner, "third-key", textFunding);
            const other = client(crypto.randomUUID(), "other-key", textFunding);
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

    it("prefers Quest, pins opted-in eligible overflow to Paid, and caps both together", async () => {
        const owner = crypto.randomUUID();
        const eligible = { quest: true, paid: true };
        const questActive = gate();
        const paidActive = gate();
        const finish = gate();
        const limits = {
            ...pilot,
            LOCAL_TEXT_CONCURRENCY_QUEST: "1",
            LOCAL_TEXT_CONCURRENCY_TOTAL: "2",
        };
        const holding = (active: ReturnType<typeof gate>) => async () => {
            active.open();
            await finish.wait;
        };
        const opted = client(owner, "first", eligible, {
            optIn: true,
            onHold: holding(questActive),
        });
        const questRun = opted.request("/?hold=1", {}, limits);
        await questActive.wait;
        const held = [questRun];
        try {
            for (const blocked of [
                client(owner, "no-opt-in", eligible),
                client(owner, "quest-only-key", eligible, {
                    optIn: true,
                    questKey: true,
                }),
                client(
                    owner,
                    "no-paid-funds",
                    { quest: true, paid: false },
                    { optIn: true },
                ),
            ]) {
                const result = await blocked.request("/", {}, limits);
                expect(result.status).toBe(429);
                expect(await result.text()).toContain(
                    "funded with Quest Pollen",
                );
            }
            const overflow = client(owner, "overflow", eligible, {
                optIn: true,
                onHold: holding(paidActive),
            });
            held.push(overflow.request("/?hold=1", {}, limits));
            await paidActive.wait;
            const busy = await opted.request("/", {}, limits);
            expect(busy.status).toBe(429);
            expect(await busy.text()).toContain("limit of 2");
        } finally {
            finish.open();
        }
        const [quest, paid] = await Promise.all(held);
        expect(await quest.text()).toBe("normal");
        expect(await paid.text()).toBe("pack");
        expect(await (await opted.request("/", {}, limits)).text()).toBe(
            "normal",
        );
        const paidOnly = client(owner, "ordinary-paid", {
            quest: false,
            paid: true,
        });
        expect(await (await paidOnly.request("/", {}, limits)).text()).toBe(
            "pack",
        );
    });

    it("replays the account 429 through streamed, detached and adapted text endpoints", async () => {
        using _fetch = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async () => Response.json({ data: [] }));
        const caller = await createTestApiKey({ user: { packBalance: 10 } });
        const account = env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
            `text-concurrency:${caller.userId}`,
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        const admission = await account.acquireTextSlot(1, 1, "paid");
        using held = admission.slot;
        expect(held).toBeDefined();
        const bindings = withInlineGenerationCoordinator({
            ...pilot,
            LOCAL_TEXT_CONCURRENCY_TOTAL: "1",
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

    it("settles a mixed wallet's opted-in detached overflow entirely from Paid", async () => {
        const model = "openai/gpt-5.4-nano";
        const caller = await createTestApiKey({
            user: { tierBalance: 10, packBalance: 10 },
        });
        await env.DB.prepare(
            "UPDATE user SET allow_paid_overflow = 1 WHERE id = ?",
        )
            .bind(caller.userId)
            .run();
        const limiter = env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
            `text-concurrency:${caller.userId}`,
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        using occupied = (await limiter.acquireTextSlot(1, 2, "quest")).slot;
        expect(occupied).toBeDefined();
        const db = drizzle(env.DB);
        const before = await getUserBalance(db, caller.userId);
        const billed: number[] = [];
        let generations = 0;
        let heldAtDispatch: number | undefined;
        using _fetch = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (input, init) => {
                const request = new Request(input, init);
                const url = new URL(request.url);
                if (url.hostname === "portkey.test") {
                    generations++;
                    const active = await env.DB.prepare(
                        "SELECT amount FROM paid_wallet_hold WHERE user_id = ? AND charged IS NULL",
                    )
                        .bind(caller.userId)
                        .first<{ amount: number }>();
                    heldAtDispatch = active?.amount;
                    return Response.json({
                        id: "chatcmpl-1",
                        object: "chat.completion",
                        created: 1,
                        model,
                        choices: [
                            {
                                index: 0,
                                finish_reason: "stop",
                                message: {
                                    role: "assistant",
                                    content: "hello",
                                },
                            },
                        ],
                        usage: {
                            prompt_tokens: 1000,
                            completion_tokens: 500,
                            total_tokens: 1500,
                        },
                    });
                }
                if (url.searchParams.get("name") === "generation_event_v2") {
                    for (const line of (await request.text())
                        .split("\n")
                        .filter(Boolean)) {
                        const event = JSON.parse(line);
                        if (event.isBilledUsage) billed.push(event.totalPrice);
                    }
                }
                return Response.json({ data: [] });
            });
        const local = {
            ...env,
            LOCAL_TEXT_CONCURRENCY_QUEST: "1",
            LOCAL_TEXT_CONCURRENCY_TOTAL: "2",
            LOCAL_PAID_POLLEN_HOLDS: "true",
            PORTKEY_GATEWAY_URL: "https://portkey.test",
        };
        const ctx = createExecutionContext();
        const req = new Request("https://gen.test/v1/chat/completions", {
            method: "POST",
            headers: {
                authorization: `Bearer ${caller.key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: crypto.randomUUID() }],
                max_tokens: 100,
            }),
        });
        const result = await worker.fetch(
            req,
            withInlineGenerationCoordinator(local),
            ctx,
        );
        const responseText = await result.text();
        await waitOnExecutionContext(ctx);
        expect(result.status, responseText).toBe(200);
        expect(generations).toBe(1);
        expect(heldAtDispatch).toBeGreaterThanOrEqual(0.5);
        expect(billed).toHaveLength(1);
        expect(billed[0]).toBeGreaterThan(0);
        const receipt = await env.DB.prepare(
            "SELECT charged FROM paid_wallet_hold WHERE user_id = ?",
        )
            .bind(caller.userId)
            .all<{ charged: number }>();
        expect(receipt.results).toEqual([{ charged: billed[0] }]);
        const after = await getUserBalance(db, caller.userId);
        expect(after.tierBalance).toBe(before.tierBalance);
        expect(before.packBalance - after.packBalance).toBeCloseTo(
            billed[0],
            10,
        );
    });

    it("recovers a slot when the request drops its RPC lease before normal release", async () => {
        const account = env.COMMUNITY_MODEL_RATE_LIMITER.getByName(
            crypto.randomUUID(),
        ) as DurableObjectStub<CommunityModelRateLimiter>;
        const { slot } = await account.acquireTextSlot(1, 1, "quest");
        if (!slot) throw new Error("Expected a slot");
        expect((await account.acquireTextSlot(1, 1, "paid")).denied).toBe(
            "total",
        );
        slot[Symbol.dispose]();
        await vi.waitFor(async () => {
            const next = await account.acquireTextSlot(1, 1, "quest");
            using replacement = next.slot;
            expect(replacement).toBeDefined();
        });
    });

    it("frees a slot when the downstream handler throws", async () => {
        const app = client(crypto.randomUUID(), "key", {
            quest: true,
            paid: false,
        });
        const bindings = { ...pilot, LOCAL_TEXT_CONCURRENCY_QUEST: "1" };
        using _fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(new Response("ok"));
        const ctx = createExecutionContext();
        expect((await app.request("/?fail=1", {}, bindings, ctx)).status).toBe(
            502,
        );
        await waitOnExecutionContext(ctx);
        expect((await app.request("/", {}, bindings)).status).toBe(200);
    });

    it("holds a disconnected Paid stream across keys until recorded usage settles", async () => {
        const first = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0.5 },
        });
        const second = await createTestApiKey({ userId: first.userId });
        const db = drizzle(env.DB);
        const model = "openai/gpt-5.4-nano";
        const bindings = {
            ...env,
            LOCAL_PAID_POLLEN_HOLDS: "true",
            PORTKEY_GATEWAY_URL: "https://portkey.test",
        };
        const gate = Promise.withResolvers<void>();
        const encoder = new TextEncoder();
        const event = (chunk: object) =>
            encoder.encode(
                `data: ${JSON.stringify({ id: "completion", object: "chat.completion.chunk", model, created: 1, ...chunk })}\n\n`,
            );
        let calls = 0;
        using _fetch = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (input, init) => {
                if (
                    new URL(new Request(input, init).url).hostname !==
                    "portkey.test"
                )
                    return Response.json({ data: [] });
                calls++;
                return new Response(
                    new ReadableStream({
                        async start(controller) {
                            controller.enqueue(
                                event({
                                    choices: [
                                        { index: 0, delta: { content: "hi" } },
                                    ],
                                }),
                            );
                            await gate.promise;
                            controller.enqueue(
                                event({
                                    choices: [],
                                    usage: {
                                        prompt_tokens: 5,
                                        completion_tokens: 1,
                                        total_tokens: 6,
                                    },
                                }),
                            );
                            controller.enqueue(
                                encoder.encode("data: [DONE]\n\n"),
                            );
                            controller.close();
                        },
                    }),
                    { headers: { "content-type": "text/event-stream" } },
                );
            });
        const start = (key: string, ctx: ExecutionContext) =>
            worker.fetch(
                new Request("https://gen.test/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        model,
                        stream: true,
                        max_tokens: 50,
                        messages: [
                            { role: "user", content: crypto.randomUUID() },
                        ],
                    }),
                }),
                bindings,
                ctx,
            );
        const ctx = createExecutionContext();
        const retryCtx = createExecutionContext();
        try {
            const response = await start(first.key, ctx);
            expect(response.status).toBe(200);
            if (!response.body) throw new Error("Expected SSE body");
            const disconnected = response.body.cancel();
            const refused = await start(second.key, retryCtx);
            expect(refused.status, await refused.text()).toBe(402);
            expect(calls).toBe(1);
            expect(await getPaidWalletAvailability(db, first.userId)).toEqual({
                balance: 0.5,
                held: 0.5,
                available: 0,
            });
            gate.resolve();
            await disconnected;
        } finally {
            gate.resolve();
            await waitOnExecutionContext(ctx);
            await waitOnExecutionContext(retryCtx);
        }
        const wallet = await getPaidWalletAvailability(db, first.userId);
        expect(wallet.held).toBe(0);
        expect(wallet.available).toBeGreaterThan(0);
        expect(wallet.available).toBeLessThan(0.5);
    });

    it("previews the Paid hold for a generation without funds, a debit, or an upstream call", async () => {
        const caller = await createTestApiKey({
            user: { packBalance: 0, tierBalance: 0 },
        });
        const bindings = { ...env, LOCAL_PAID_POLLEN_HOLDS: "true" };
        const ctx = createExecutionContext();
        const base = "https://gen.test/local/paid-hold";
        const headers = {
            authorization: `Bearer ${caller.key}`,
            "content-type": "application/json",
        };
        const chat = () =>
            new Request(`${base}/v1/chat/completions`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    model: "openai/gpt-5.4-nano",
                    messages: [{ role: "user", content: "Hello" }],
                    max_tokens: 12,
                }),
            });
        const response = await worker.fetch(chat(), bindings, ctx);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toEqual({ paidPollenHold: 0.5 });
        const video = await worker.fetch(
            new Request(
                base +
                    "/video/clouds?model=google/veo-3.1-fast&duration=8&resolution=1080p&audio=true",
                { headers },
            ),
            bindings,
            ctx,
        );
        expect(video.status, await video.clone().text()).toBe(200);
        expect(
            (await video.json<{ paidPollenHold: number }>()).paidPollenHold,
        ).toBeGreaterThan(0.5);
        expect(
            await env.DB.prepare(
                "SELECT COUNT(*) AS n FROM paid_wallet_hold WHERE user_id = ?",
            )
                .bind(caller.userId)
                .first("n"),
        ).toBe(0);
        const disabled = await worker.fetch(
            chat(),
            { ...bindings, ENVIRONMENT: "production" },
            ctx,
        );
        expect(disabled.status).toBe(404);
        await waitOnExecutionContext(ctx);
    });

    it.each(["test", "staging", "production"] as const)(
        "exposes the wallet trial configuration only in local environments (%s)",
        async (environment) => {
            const ctx = createExecutionContext();
            const bindings = {
                ...pilot,
                ENVIRONMENT: environment,
                LOCAL_TEXT_CONCURRENCY_QUEST: "-3",
                LOCAL_QUEST_DAILY_POLLEN: "2.5",
                LOCAL_PAID_POLLEN_HOLDS: "true",
            };
            const response = await worker.fetch(
                new Request("http://localhost/local/wallet-limits"),
                bindings,
                ctx,
            );
            expect(response.status).toBe(environment === "test" ? 200 : 404);
            if (environment === "test") {
                expect(await response.json()).toEqual({
                    questConcurrency: 0,
                    totalConcurrency: 200,
                    dailyQuestPollen: 2.5,
                    paidRequestHold: 0.5,
                });
            }
            await waitOnExecutionContext(ctx);
        },
    );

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
                            LOCAL_TEXT_CONCURRENCY_QUEST: limit,
                        },
                    )
                ).status,
            ).toBe(200);
        },
    );
});
