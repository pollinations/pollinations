import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { apikey, user } from "@shared/db/better-auth.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import {
    TEXT_BALANCE_NOTICE_ENABLED,
    TEXT_PERMISSION_NOTICE_ENABLED,
} from "../src/middleware/text-balance-notice.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

afterEach(() => vi.restoreAllMocks());

const model = "openai/gpt-5.4-nano";

beforeEach(async () => {
    await env.KV.put(
        "model-stats-v3",
        JSON.stringify({
            value: { data: [{ model, avg_cost_usd: 0.001 }] },
            ttl: 3600,
        }),
    );
});

describe("text balance notice", () => {
    const enabled = TEXT_BALANCE_NOTICE_ENABLED;

    it.each([false, true])(
        "blocks Quest spending during the global pause, quest-only=%s",
        async (questPollenOnly) => {
            const caller = await createTestApiKey({
                user: {
                    tierBalance: 100,
                    packBalance: questPollenOnly ? 5 : 0,
                },
                questPollenOnly,
            });
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    `https://gen.pollinations.ai/text/hello?model=${model}&json=true`,
                    {
                        headers: { Authorization: `Bearer ${caller.key}` },
                    },
                ),
                { ...env, QUEST_SPENDING_PAUSED: "on" },
                ctx,
            );
            expect(response.status, await response.text()).toBe(402);
            await waitOnExecutionContext(ctx);
            expect(
                await getUserBalance(drizzle(env.DB), caller.userId),
            ).toEqual({
                tierBalance: 100,
                packBalance: questPollenOnly ? 5 : 0,
            });
        },
    );

    it.each([false, true])(
        "refuses locked Quest spending through the authenticated text route, quest-only=%s",
        async (questPollenOnly) => {
            const caller = await createTestApiKey();
            await drizzle(env.DB)
                .update(apikey)
                .set({ questPollenOnly })
                .where(eq(apikey.id, caller.id));
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json({ data: [] }),
            );
            await drizzle(env.DB)
                .update(user)
                .set({
                    tierBalance: 5,
                    packBalance: questPollenOnly ? 3 : 0,
                    questPollenRestricted: true,
                })
                .where(eq(user.id, caller.userId));
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    `https://gen.pollinations.ai/text/hello?model=${model}`,
                    {
                        headers: { Authorization: `Bearer ${caller.key}` },
                    },
                ),
                env,
                ctx,
            );
            const text = await response.text();
            expect(response.status).toBe(enabled ? 200 : 402);
            expect(text).toContain(
                enabled ? "Quest balance is locked" : "QUEST_POLLEN_RESTRICTED",
            );
            expect(text).toContain("/top-up?ref=quest_pollen_restricted");
            expect(text).toContain("hello@pollinations.ai");
            expect(text).not.toContain("/quests?");
            if (questPollenOnly) {
                // This caller can use its funded paid balance by editing the key.
                expect(text).toContain(
                    `/edit-key?id=${caller.id}&ref=agent_quest_pollen_only`,
                );
            } else {
                expect(text).not.toContain("/edit-key?");
            }
            expect(
                (await getUserBalance(drizzle(env.DB), caller.userId))
                    .tierBalance,
            ).toBe(5);
            await waitOnExecutionContext(ctx);
        },
    );

    it.each([false, true])("handles HEAD with json=%s", async (json) => {
        const caller = await createTestApiKey();
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({ data: [] }),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                `https://gen.pollinations.ai/text/hello?model=${model}&json=${json}`,
                {
                    method: "HEAD",
                    headers: { Authorization: `Bearer ${caller.key}` },
                },
            ),
            env,
            ctx,
        );
        expect(response.status).toBe(enabled && !json ? 200 : 402);
        expect(await response.text()).toBe("");
        await waitOnExecutionContext(ctx);
    });

    it.each([
        { path: "/text/hello", body: undefined, textOnly: false },
        { path: "/text", body: {}, textOnly: false },
        {
            path: "/v1/chat/completions",
            body: { modalities: ["text", "audio"] },
            textOnly: false,
        },
        {
            path: "/v1/chat/completions",
            body: { modalities: ["text"] },
            textOnly: true,
        },
    ])(
        "preserves audio contracts on $path textOnly=$textOnly",
        async ({ path, body, textOnly }) => {
            const caller = await createTestApiKey();
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                Response.json({ data: [] }),
            );
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    `https://gen.pollinations.ai${path}?model=openai-audio`,
                    {
                        method: body ? "POST" : "GET",
                        headers: {
                            Authorization: `Bearer ${caller.key}`,
                            "Content-Type": "application/json",
                        },
                        ...(body && {
                            body: JSON.stringify({
                                model: "openai-audio",
                                messages: [{ role: "user", content: "hello" }],
                                ...body,
                            }),
                        }),
                    },
                ),
                env,
                ctx,
            );
            const text = await response.text();
            expect(response.status, text).toBe(enabled && textOnly ? 200 : 402);
            expect(text).toContain(
                enabled && textOnly
                    ? "/top-up?ref=agent_low_balance_topup"
                    : "INSUFFICIENT_BALANCE",
            );
            await waitOnExecutionContext(ctx);
        },
    );

    it.each([
        { path: "/text/hello", stream: false },
        { path: "/text/hello", stream: true },
        { path: "/text", stream: false },
        { path: "/text", stream: true },
        { path: "/v1/chat/completions", stream: false },
        { path: "/v1/chat/completions", stream: true },
        { path: "/v1/responses", stream: false },
        { path: "/v1/responses", stream: true },
    ])(
        "presents $path stream=$stream without caching or billing",
        async ({ path, stream }) => {
            const caller = await createTestApiKey({
                user: { tierBalance: 0.0003, packBalance: 0.0004 },
                pollenBudget: 1,
            });
            const events: TinybirdEvent[] = [];
            const otherRequests: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const request = new Request(input, init);
                    if (new URL(request.url).pathname === "/v0/events") {
                        events.push(
                            ...(await request.text())
                                .trim()
                                .split("\n")
                                .map((line) => JSON.parse(line)),
                        );
                    } else {
                        otherRequests.push(request.url);
                    }
                    return Response.json({ data: [] });
                },
            );
            const bindings = {
                ...withInlineGenerationCoordinator(env),
                TINYBIRD_INGEST_URL:
                    "https://tinybird.test/v0/events?name=generation_event_v2",
            };
            const get = path.startsWith("/text/");
            const url = `https://gen.pollinations.ai${path}?model=${model}&stream=${stream}&seed=123`;
            const request = () =>
                new Request(url, {
                    method: get ? "GET" : "POST",
                    headers: {
                        Authorization: `Bearer ${caller.key}`,
                        "Content-Type": "application/json",
                    },
                    ...(!get && {
                        body: JSON.stringify({
                            model,
                            stream,
                            ...(path === "/v1/responses"
                                ? { input: "hello" }
                                : {
                                      messages: [
                                          { role: "user", content: "hello" },
                                      ],
                                  }),
                        }),
                    }),
                });
            const beforeCache = (await env.TEXT_BUCKET.list()).objects.map(
                (object) => object.key,
            );
            // An identical retry must be checked again, never served the notice from cache.
            for (let attempt = 0; attempt < 2; attempt++) {
                const ctx = createExecutionContext();
                const response = await worker.fetch(request(), bindings, ctx);
                const body = await response.text();
                await waitOnExecutionContext(ctx);
                expect(response.status, body).toBe(
                    TEXT_BALANCE_NOTICE_ENABLED ? 200 : 402,
                );
                expect(response.headers.get("x-cache")).not.toBe("HIT");
                if (TEXT_BALANCE_NOTICE_ENABLED) {
                    expect(response.headers.get("cache-control")).toBe(
                        "private, no-store",
                    );
                    expect(body).toContain("?ref=agent_low_balance_topup");
                    expect(body).toContain("?ref=agent_low_balance_quests");
                    expect(body).not.toMatch(/\$0\.000[34]/);
                    if (stream) {
                        expect(response.headers.get("content-type")).toContain(
                            "text/event-stream",
                        );
                        expect(body).toContain("data: [DONE]");
                        expect(body).toContain(
                            path === "/v1/responses"
                                ? '"type":"response.completed"'
                                : '"finish_reason":"stop"',
                        );
                    } else if (path === "/v1/responses") {
                        expect(JSON.parse(body)).toMatchObject({
                            status: "completed",
                            usage: { total_tokens: 0 },
                            output: [{ role: "assistant" }],
                        });
                    } else if (path === "/v1/chat/completions") {
                        expect(JSON.parse(body)).toMatchObject({
                            usage: { total_tokens: 0 },
                            choices: [
                                {
                                    message: { role: "assistant" },
                                    finish_reason: "stop",
                                },
                            ],
                        });
                    }
                }
            }
            expect(otherRequests).toEqual([]);
            expect(
                (await env.TEXT_BUCKET.list()).objects.map(
                    (object) => object.key,
                ),
            ).toEqual(beforeCache);
            expect(events).toHaveLength(2);
            for (const event of events)
                expect(event).toMatchObject({
                    responseStatus: 402,
                    errorResponseCode: "INSUFFICIENT_BALANCE",
                    isBilledUsage: false,
                    totalPrice: 0,
                });
            const db = drizzle(env.DB);
            expect(await getUserBalance(db, caller.userId)).toMatchObject({
                tierBalance: 0.0003,
                packBalance: 0.0004,
            });
            expect(
                (
                    await db
                        .select()
                        .from(apikey)
                        .where(eq(apikey.id, caller.id))
                )[0].pollenBalance,
            ).toBe(1);

            // A funded retry must pass access checks, not replay the previous notice.
            await db
                .update(user)
                .set({ packBalance: 10 })
                .where(eq(user.id, caller.userId));
            const fundedCtx = createExecutionContext();
            const funded = await worker.fetch(request(), bindings, fundedCtx);
            expect(await funded.text()).not.toContain(
                "?ref=agent_low_balance_topup",
            );
            expect(funded.status).not.toBe(402);
            await waitOnExecutionContext(fundedCtx);
        },
    );

    it.each([
        { path: "/text/hello?json=true", body: undefined },
        { path: "/text", body: { jsonMode: true } },
        { path: "/text", body: { json: "TRUE", stream: true } },
        { path: "/v1/chat/completions", body: { jsonMode: true } },
        { path: "/v1/chat/completions", body: { json: "true" } },
        { path: "/text", body: { response_format: { type: "json_object" } } },
        {
            path: "/v1/chat/completions",
            body: { response_format: { type: "json_object" } },
        },
        {
            path: "/v1/chat/completions",
            body: {
                response_format: {
                    type: "json_schema",
                    json_schema: { name: "test", schema: { type: "object" } },
                },
                stream: true,
            },
        },
        {
            path: "/v1/responses",
            body: {
                text: {
                    format: {
                        type: "json_schema",
                        name: "test",
                        schema: { type: "object" },
                    },
                },
            },
        },
    ])("preserves 402 for JSON output on $path", async ({ path, body }) => {
        const caller = await createTestApiKey();
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({ data: [] }),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                method: body ? "POST" : "GET",
                headers: {
                    Authorization: `Bearer ${caller.key}`,
                    "Content-Type": "application/json",
                },
                ...(body && {
                    body: JSON.stringify({
                        model,
                        ...(path === "/v1/responses"
                            ? { input: "hello" }
                            : {
                                  messages: [
                                      { role: "user", content: "hello" },
                                  ],
                              }),
                        ...body,
                    }),
                }),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        expect(response.status, text).toBe(402);
        expect(text).toContain("INSUFFICIENT_BALANCE");
        await waitOnExecutionContext(ctx);
    });
});

it.each([
    { metadata: undefined, referer: undefined, redirect: null },
    {
        metadata: { redirectOrigin: "https://app.example" },
        referer: "https://chat.example/c/1",
        redirect: "https://app.example",
    },
    {
        metadata: undefined,
        referer: "https://chat.example/c/1",
        redirect: "https://chat.example",
    },
])(
    "links key budget exhaustion to the key editor (redirect=$redirect)",
    async ({ metadata, referer, redirect }) => {
        const caller = await createTestApiKey({
            user: { packBalance: 10 },
            pollenBudget: 0.0007,
            metadata,
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({ data: [] }),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${caller.key}`,
                    "Content-Type": "application/json",
                    ...(referer && { Referer: referer }),
                },
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "hello" }],
                }),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        if (!TEXT_BALANCE_NOTICE_ENABLED) {
            expect(response.status, text).toBe(402);
            expect(text).toContain("KEY_BUDGET_EXHAUSTED");
        } else {
            expect(response.status, text).toBe(200);
            const link = new URL(
                `https://enter.pollinations.ai/edit-key?id=${caller.id}&ref=agent_key_budget`,
            );
            if (redirect) link.searchParams.set("redirect", redirect);
            expect(text).toContain(`[Raise the key budget](<${link}>)`);
            expect(text).not.toContain("$0.0007");
            expect(text).toContain("$0.001");
            expect(text).not.toContain("/quests?");
        }
        await waitOnExecutionContext(ctx);
    },
);

it("refuses a key with no budget left when the model has no cost history", async () => {
    // Without history the estimate is 0, as for an hour after a failed stats
    // fetch: the charge is only known once the provider reports usage.
    await env.KV.put(
        "model-stats-v3",
        JSON.stringify({ value: { data: [] }, ttl: 3600 }),
    );
    const caller = await createTestApiKey({
        user: { tierBalance: 0, packBalance: 10 },
        pollenBudget: 0,
    });
    let providerCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
            return Response.json({ data: [] });
        }
        providerCalls++;
        return Response.json({
            id: "chatcmpl-no-history",
            object: "chat.completion",
            created: 1,
            model,
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "paid result" },
                    finish_reason: "stop",
                },
            ],
            usage: {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
            },
        });
    });
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/chat/completions", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${caller.key}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: "no cost history" }],
            }),
        }),
        env,
        ctx,
    );
    const text = await response.text();
    await waitOnExecutionContext(ctx);
    expect(text).toContain(
        TEXT_BALANCE_NOTICE_ENABLED ? "/edit-key?id=" : "KEY_BUDGET_EXHAUSTED",
    );
    expect(providerCalls).toBe(0);
    expect(await getUserBalance(drizzle(env.DB), caller.userId)).toEqual({
        tierBalance: 0,
        packBalance: 10,
    });
});

it.each([
    { paidOnly: true, questPollenOnly: false },
    { paidOnly: true, questPollenOnly: true },
    { paidOnly: false, questPollenOnly: true },
])(
    "links to ways to pay for the model, paidOnly=$paidOnly questPollenOnly=$questPollenOnly",
    async ({ paidOnly, questPollenOnly }) => {
        const requested = paidOnly ? "inception/mercury-2" : model;
        await env.KV.put(
            "model-stats-v3",
            JSON.stringify({
                value: { data: [{ model: requested, avg_cost_usd: 0.001 }] },
                ttl: 3600,
            }),
        );
        const caller = await createTestApiKey({
            user: {
                tierBalance: paidOnly ? 100 : 0.0003,
                packBalance: questPollenOnly ? 5 : 0,
            },
            questPollenOnly,
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({ data: [] }),
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                `https://gen.pollinations.ai/text/hello?model=${requested}`,
                {
                    headers: { Authorization: `Bearer ${caller.key}` },
                },
            ),
            env,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        if (!TEXT_BALANCE_NOTICE_ENABLED) {
            expect(response.status, text).toBe(402);
            expect(text).toContain(
                questPollenOnly ? "QUEST_POLLEN_ONLY" : "INSUFFICIENT_BALANCE",
            );
        } else {
            expect(response.status, text).toBe(200);
            expect(text).toContain(
                questPollenOnly
                    ? `/edit-key?id=${caller.id}&ref=agent_quest_pollen_only`
                    : "/top-up?ref=agent_low_balance_topup",
            );
            if (paidOnly) {
                expect(text).toContain("paid balance");
                expect(text).not.toContain("/quests?");
            } else {
                expect(text).toContain(
                    "/quests?ref=agent_quest_pollen_only_quests",
                );
                expect(text).not.toContain("$0.0003");
            }
        }
    },
);

it.each([
    { name: "plain chat", responseFormat: undefined },
    { name: "JSON", responseFormat: { type: "json_object" } },
])(
    "answers a blocked model with the grant link ($name)",
    async ({ responseFormat }) => {
        const caller = await createTestApiKey({
            user: { packBalance: 10 },
            allowedModels: ["black-forest-labs/flux.1-schnell"],
        });
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${caller.key}`,
                    "Content-Type": "application/json",
                    Referer: "https://chat.example/c/1",
                },
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "hello" }],
                    response_format: responseFormat,
                }),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        // The chat reply and the plain 403 carry the same link. The key lists a
        // model ID, so the link asks for this one model.
        const link = new URL("https://enter.pollinations.ai/grant");
        link.search = new URLSearchParams({
            id: caller.id,
            model,
            ref: "agent_grant",
            redirect: "https://chat.example",
        }).toString();
        if (TEXT_PERMISSION_NOTICE_ENABLED && !responseFormat) {
            expect(response.status, text).toBe(200);
            expect(text).toContain(`[allow it for this key](<${link}>)`);
        } else {
            // JSON callers parse the body, so they keep the plain 403.
            expect(response.status, text).toBe(403);
            expect(JSON.parse(text).error).toMatchObject({
                message: expect.stringContaining(`Allow it at ${link}`),
                fixUrl: link.toString(),
            });
        }
        await waitOnExecutionContext(ctx);
    },
);

describe("Quest-funded cost estimate", () => {
    // The 30 Nov 2026 attack: ~900k characters on an expensive model,
    // sent many times at once from an account with $0.25 of Quest balance.
    const attack = {
        model: "openai/gpt-6.2-sol",
        messages: [{ role: "user", content: "x".repeat(900_000) }],
    };

    function mockProvider(answered?: Promise<void>) {
        const bodies: Record<string, unknown>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (
                    !new URL(request.url).pathname.endsWith("/chat/completions")
                )
                    return Response.json({ data: [] });
                bodies.push(await request.json());
                await answered;
                return Response.json({
                    id: "chatcmpl-quest",
                    object: "chat.completion",
                    created: 1,
                    model,
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 10,
                        completion_tokens: 5,
                        total_tokens: 15,
                    },
                });
            },
        );
        return bodies;
    }

    async function chat(key: string, body: Record<string, unknown>) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        return { status: response.status, text };
    }

    it("refuses the attack replay before calling a provider", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 0.25, packBalance: 0 },
        });
        const bodies = mockProvider();
        const results = await Promise.all(
            Array.from({ length: 20 }, () => chat(caller.key, attack)),
        );
        for (const { text } of results)
            expect(text).toContain("can cost up to");
        expect(bodies).toHaveLength(0);
        expect(await getUserBalance(drizzle(env.DB), caller.userId)).toEqual({
            tierBalance: 0.25,
            packBalance: 0,
        });
    });

    it.each([0, 0.25])(
        "leaves a request the paid balance covers unchanged, Quest balance %s",
        async (tierBalance) => {
            const caller = await createTestApiKey({
                user: { tierBalance, packBalance: 100 },
            });
            const bodies = mockProvider();
            const { status, text } = await chat(caller.key, {
                ...attack,
                model,
            });
            expect(status, text).toBe(200);
            expect(bodies).toHaveLength(1);
            expect(bodies[0].max_tokens).toBeUndefined();
            expect(bodies[0].max_completion_tokens).toBeUndefined();
        },
    );

    it("prices the answer limit the caller sets", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 0.25, packBalance: 0 },
        });
        const bodies = mockProvider();
        const { text } = await chat(caller.key, {
            model: attack.model,
            messages: [{ role: "user", content: "write a long story" }],
            max_tokens: 100_000,
        });
        expect(text, text).toContain("can cost up to");
        expect(bodies).toHaveLength(0);
    });

    it("lets the Quest balance pay for two requests at once per account", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 5, packBalance: 0 },
        });
        let answer = () => {};
        const bodies = mockProvider(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        const request = (content: string) =>
            chat(caller.key, {
                model,
                messages: [{ role: "user", content }],
            });
        const running = [request("first"), request("second")];
        await vi.waitFor(() => expect(bodies).toHaveLength(2));
        const third = await request("third");
        expect(third.status, third.text).toBe(429);
        expect(third.text).toContain("2 requests at a time");
        answer();
        for (const { status, text } of await Promise.all(running))
            expect(status, text).toBe(200);
        const fourth = await request("fourth");
        expect(fourth.status, fourth.text).toBe(200);
    });

    it("refuses Quest-only requests with no known maximum cost", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 1, packBalance: 0 },
        });
        const bodies = mockProvider();
        const { text } = await chat(caller.key, {
            model,
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: { url: "https://example.com/a.png" },
                        },
                    ],
                },
            ],
        });
        expect(text, text).toContain("known maximum cost");
        expect(bodies).toHaveLength(0);
    });

    it("doesn't limit an account that has bought Pollen before", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 5, packBalance: 0 },
        });
        await drizzle(env.DB)
            .update(user)
            .set({ lastPackPollen: 10 })
            .where(eq(user.id, caller.userId));
        let answer = () => {};
        const bodies = mockProvider(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        const running = Array.from({ length: 3 }, (_, i) =>
            chat(caller.key, {
                model,
                messages: [{ role: "user", content: `request ${i}` }],
            }),
        );
        await vi.waitFor(() => expect(bodies).toHaveLength(3));
        answer();
        for (const { status, text } of await Promise.all(running))
            expect(status, text).toBe(200);
    });

    it("lets the Quest balance pay for 30 requests a minute per account", async () => {
        const caller = await createTestApiKey({
            user: { tierBalance: 5, packBalance: 0 },
        });
        const bodies = mockProvider();
        for (let i = 0; i < 30; i++) {
            const { status, text } = await chat(caller.key, {
                model,
                messages: [{ role: "user", content: `request ${i}` }],
            });
            expect(status, text).toBe(200);
        }
        const { status, text } = await chat(caller.key, {
            model,
            messages: [{ role: "user", content: "request 30" }],
        });
        expect(status, text).toBe(429);
        expect(text).toContain("30 requests a minute");
        expect(bodies).toHaveLength(30);
    });
});
