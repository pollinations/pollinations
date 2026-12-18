import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { defaultKeyHasher } from "@better-auth/api-key";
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
            // The reply stays a chat message; the header is what makes the failure
            // machine-readable. Disabled means the plain 402, so no notice is claimed.
            expect(response.headers.get("X-Pollinations-Notice")).toBe(
                enabled ? "QUEST_POLLEN_RESTRICTED" : null,
            );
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

            // A funded retry must pass access checks, not replay the previous
            // notice, once the key's remembered wallet has lapsed.
            await db
                .update(user)
                .set({ packBalance: 10 })
                .where(eq(user.id, caller.userId));
            // Evict the remembered key instead of waiting out its cache window.
            await (await caches.open("valid-api-keys")).delete(
                new URL(
                    `/__valid-api-key/${await defaultKeyHasher(caller.key)}`,
                    url,
                ),
            );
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
            expect(text).toMatch(
                /This request needs (?:about )?\$0\.\d+ available\./,
            );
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

it.each([
    { requested: "qwen-safety", notice: false },
    { requested: "qwen3guard-gen-8b", notice: false },
    // The exception stays narrow: other paid-only models still get the notice.
    { requested: "inception/mercury-2", notice: TEXT_BALANCE_NOTICE_ENABLED },
])(
    "refuses a quest-only key for paid-only $requested, notice=$notice",
    async ({ requested, notice }) => {
        const caller = await createTestApiKey({
            user: { tierBalance: 100, packBalance: 5 },
            questPollenOnly: true,
        });
        const upstream = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(Response.json({ data: [] }));
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${caller.key}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: requested,
                    messages: [{ role: "user", content: "Is this safe?" }],
                }),
            }),
            env,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        if (notice) {
            // The refusal is answered as a chat reply; only the header names it.
            expect(response.status, text).toBe(200);
            expect(response.headers.get("X-Pollinations-Notice")).toBe(
                "QUEST_POLLEN_ONLY",
            );
        } else {
            expect(response.status, text).toBe(402);
            expect(response.headers.get("X-Pollinations-Notice")).toBeNull();
            expect(JSON.parse(text).error.code).toBe("QUEST_POLLEN_ONLY");
        }
        expect(
            upstream.mock.calls.some(
                ([input]) =>
                    new URL(input instanceof Request ? input.url : input)
                        .hostname === "oai.endpoints.kepler.ai.cloud.ovh.net",
            ),
        ).toBe(false);
        expect(await getUserBalance(drizzle(env.DB), caller.userId)).toEqual({
            tierBalance: 100,
            packBalance: 5,
        });
    },
);
