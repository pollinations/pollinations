import {
    createExecutionContext,
    env,
    listDurableObjectIds,
    runDurableObjectAlarm,
    runInDurableObject,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import * as billing from "@shared/billing/track-helpers.ts";
import {
    atRequestLimit,
    hasBoughtPack,
    releaseWalletHold,
    reserveWalletHold,
    settleWalletHold,
    UNPAID_REQUESTS_AT_ONCE,
} from "@shared/billing/wallet-holds.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import {
    getRegistryModelDefinition,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FallbackCandidate } from "../src/fallback.ts";
import worker from "../src/index.ts";
import {
    ASSUMED_OUTPUT_TOKENS,
    audioAttemptCost,
    reserveAttemptFunds,
    textAttemptCost,
    UNSIZED_HOLD,
} from "../src/utils/wallet-hold.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const db = drizzle(env.DB);
// How every balance refusal states what it needs.
const REFUSED = /This request needs [^.]*\.\d+ available\./;
// Any Azure text and speech model the provider mocks below can answer for.
// Balances are sized from each request's own hold, never from a listed price.
const TEXT_MODEL = "openai/gpt-5.4-nano";
const SPEECH_MODEL = "openai/tts-1-hd";

afterEach(() => vi.restoreAllMocks());

async function account(balances: {
    tier?: number;
    pack?: number;
    bought?: number;
}) {
    const created = await createTestApiKey({
        expiresIn: 600,
        user: {
            tierBalance: balances.tier ?? 0,
            packBalance: balances.pack ?? 0,
        },
    });
    if (balances.bought) await buyPack(created.userId, balances.bought);
    return created;
}

/** A completed Stripe pack purchase, as the checkout webhook records it. */
async function buyPack(userId: string, usd: number) {
    await db.run(sql`
        INSERT INTO stripe_checkout_credits
            (session_id, event_id, event_type, user_id, pollen_credited)
        VALUES (${crypto.randomUUID()}, ${crypto.randomUUID()},
            'checkout.session.completed', ${userId}, ${usd})`);
}

async function heldTotal(userId: string) {
    const row = await db.get<{ held: number }>(sql`
        SELECT COALESCE(SUM(amount), 0) AS held
        FROM wallet_hold WHERE user_id = ${userId}`);
    return row?.held ?? 0;
}

const hold = (userId: string, bucket: "tier" | "pack", amount: number) => ({
    id: crypto.randomUUID(),
    userId,
    bucket,
    amount,
});

describe("wallet hold ledger", () => {
    it("admits only the holds one balance can pay, however many arrive at once", async () => {
        const { userId } = await account({ tier: 0.25, bought: 2 });
        const results = await Promise.all(
            Array.from({ length: 100 }, () =>
                reserveWalletHold(db, hold(userId, "tier", 0.01)),
            ),
        );
        expect(results.filter(Boolean)).toHaveLength(25);
        expect(await heldTotal(userId)).toBeCloseTo(0.25, 8);
    });

    it("settles once, removes the hold and keeps Quest and Paid apart", async () => {
        const { userId } = await account({ tier: 1, pack: 2 });
        const first = hold(userId, "pack", 1.5);
        expect(await reserveWalletHold(db, first)).toBe(true);
        expect(await reserveWalletHold(db, hold(userId, "pack", 1.5))).toBe(
            false,
        );

        expect(await settleWalletHold(db, userId, first.id, 0.4)).toMatchObject(
            { bucket: "pack", held: 1.5, packBalance: 1.6 },
        );
        expect(
            await settleWalletHold(db, userId, first.id, 0.4),
        ).toBeUndefined();
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 1,
            packBalance: 1.6,
        });
        expect(await heldTotal(userId)).toBe(0);

        const quest = hold(userId, "tier", 1);
        expect(await reserveWalletHold(db, quest)).toBe(true);
        await releaseWalletHold(db, userId, quest.id);
        expect(await reserveWalletHold(db, hold(userId, "tier", 1))).toBe(true);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 1,
        });
    });

    it("never reserves a restricted Quest balance", async () => {
        const { userId } = await account({ tier: 5 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        expect(await reserveWalletHold(db, hold(userId, "tier", 0.01))).toBe(
            false,
        );
    });

    it("stops counting a hold its request left behind an hour ago", async () => {
        const { userId } = await account({ tier: 0.25 });
        const stale = hold(userId, "tier", 0.25);
        expect(await reserveWalletHold(db, stale)).toBe(true);
        expect(await reserveWalletHold(db, hold(userId, "tier", 0.25))).toBe(
            false,
        );
        await db.run(sql`
            UPDATE wallet_hold SET created_at = unixepoch() - 3601
            WHERE id = ${stale.id}`);
        expect(await reserveWalletHold(db, hold(userId, "tier", 0.25))).toBe(
            true,
        );
    });
});

describe("requests at once before the first top-up", () => {
    const burst = (userId: string, count: number) =>
        Promise.all(
            Array.from({ length: count }, () =>
                reserveWalletHold(db, hold(userId, "tier", 0.01)),
            ),
        );

    it("starts 5 and refuses the 6th, however many arrive at once", async () => {
        const { userId } = await account({ tier: 10 });
        expect((await burst(userId, 50)).filter(Boolean)).toHaveLength(
            UNPAID_REQUESTS_AT_ONCE,
        );
        expect(await atRequestLimit(db, userId)).toBe(true);
        expect(await reserveWalletHold(db, hold(userId, "pack", 0.01))).toBe(
            false,
        );
    });

    it("frees a slot when a request ends", async () => {
        const { userId } = await account({ tier: 10 });
        const first = hold(userId, "tier", 0.01);
        expect(await reserveWalletHold(db, first)).toBe(true);
        await burst(userId, UNPAID_REQUESTS_AT_ONCE);
        await releaseWalletHold(db, userId, first.id);
        expect(await atRequestLimit(db, userId)).toBe(false);
        expect(await reserveWalletHold(db, hold(userId, "tier", 0.01))).toBe(
            true,
        );
    });

    it("is lifted by a $2 pack purchase, not by less", async () => {
        const { userId } = await account({ tier: 10 });
        await buyPack(userId, 1);
        expect(await hasBoughtPack(db, userId)).toBe(false);
        expect((await burst(userId, 20)).filter(Boolean)).toHaveLength(
            UNPAID_REQUESTS_AT_ONCE,
        );
        await buyPack(userId, 2);
        expect(await hasBoughtPack(db, userId)).toBe(true);
        expect((await burst(userId, 20)).every(Boolean)).toBe(true);
        expect(await atRequestLimit(db, userId)).toBe(false);
    });
});

describe("text attempt cost", () => {
    // One unit per answer token and nothing for input isolates the answer size.
    const model = (overrides: Partial<ModelDefinition> = {}) =>
        ({
            category: "text",
            provider: "azure",
            priceMultiplier: 1,
            supportedParameters: ["max_tokens"],
            cost: { completionTextTokens: 1 },
            ...overrides,
        }) as ModelDefinition;
    const messages = (content: string | unknown[]) => [
        { role: "user", content },
    ];

    it("sets aside the price, not our cost, when a model sells below cost", () => {
        expect(
            textAttemptCost(model({ priceMultiplier: 0.5 }), {
                messages: messages("hi"),
                max_tokens: 500,
            }),
        ).toBe(250);
    });

    it("sizes the answer by the request's limit, an assumption without one, and the model's own maximum", () => {
        expect(
            textAttemptCost(model(), {
                messages: messages("hi"),
                max_tokens: 500,
            }),
        ).toBe(500);
        expect(textAttemptCost(model(), { messages: messages("hi") })).toBe(
            ASSUMED_OUTPUT_TOKENS,
        );
        expect(
            textAttemptCost(model({ maxCompletionTokens: 100 }), {
                messages: messages("hi"),
            }),
        ).toBe(100);
    });

    it("sizes the input at a quarter of its bytes, at the highest rate, within the context window", () => {
        const input = model({
            cost: { promptTextTokens: 1, promptCacheWriteTokens: 2 },
        });
        const megabyte = textAttemptCost(input, {
            messages: messages("x".repeat(1_000_000)),
        });
        expect(megabyte).toBeGreaterThan(500_000);
        expect(megabyte).toBeLessThan(510_000);
        expect(
            textAttemptCost(
                { ...input, contextLength: 1000 },
                { messages: messages("x".repeat(1_000_000)) },
            ),
        ).toBe(2000);
    });

    it.each([
        ["web search", { messages: messages("hi"), web_search_options: {} }],
        [
            "built-in tools",
            { messages: messages("hi"), tools: [{ type: "web_search" }] },
        ],
        [
            "predicted output",
            {
                messages: messages("hi"),
                prediction: { type: "content", content: "hi" },
            },
        ],
    ])("sets aside at least the size of a request with %s", (_, request) => {
        expect(textAttemptCost(model(), request)).toEqual({
            atLeast: ASSUMED_OUTPUT_TOKENS,
        });
        const huge = textAttemptCost(model({ cost: { promptTextTokens: 1 } }), {
            ...request,
            messages: messages("x".repeat(1_000_000)),
        }) as { atLeast: number };
        expect(huge.atLeast).toBeGreaterThan(250_000);
    });

    it("counts text in a tool's schema by its bytes, even when labelled as an image", () => {
        const input = model({ cost: { promptTextTokens: 1 } });
        const hidden = {
            type: "image_url",
            image_url: { url: "x".repeat(1_000_000) },
        };
        const sized = textAttemptCost(input, {
            messages: messages("hi"),
            tools: [
                {
                    type: "function",
                    function: { name: "f", parameters: { hidden } },
                },
            ],
        }) as number;
        expect(sized).toBeGreaterThan(250_000);
    });

    it("sizes inline audio by its bytes, and media sent by link as filling the context window", () => {
        const listener = model({
            contextLength: 1_000_000,
            cost: { promptTextTokens: 1, promptAudioTokens: 2 },
        });
        const audio = (part: Record<string, unknown>) =>
            textAttemptCost(listener, {
                messages: messages([{ type: "input_audio", ...part }]),
            }) as number;
        const inline = audio({ input_audio: { data: "A".repeat(40_000) } });
        // 10,000 tokens at the audio rate.
        expect(inline).toBeGreaterThan(20_000);
        expect(inline).toBeLessThan(20_100);
        for (const linked of [
            { input_audio: { url: "https://example.com/a.mp3" } },
            { input_audio: { file_id: "file-1" } },
        ])
            expect(audio(linked)).toBe(2_000_000);
        expect(
            textAttemptCost(listener, {
                input: [
                    {
                        type: "input_file",
                        file_url: "https://example.com/a.pdf",
                    },
                ],
            }),
        ).toBe(2_000_000);
    });

    it("sizes Responses and decision requests the same way", () => {
        const reader = (category: string) =>
            model({
                category,
                supportedParameters: ["max_tokens"],
                cost: { promptTextTokens: 1, completionTextTokens: 1 },
            } as never);
        expect(
            textAttemptCost(reader("text"), {
                input: "x".repeat(4000),
                max_output_tokens: 500,
            }),
        ).toBeGreaterThan(1000 + 500);
        expect(
            textAttemptCost(reader("decision"), {
                state: "x".repeat(4000),
                questions: [],
            }),
        ).toBeGreaterThan(1000);
    });

    it("sizes an attached image by a fixed allowance, never by its file size", () => {
        const vision = model({
            cost: { promptTextTokens: 1, promptImageTokens: 2 },
        });
        const withImage = (url: string) =>
            textAttemptCost(vision, {
                messages: messages([
                    { type: "text", text: "hi" },
                    { type: "image_url", image_url: { url } },
                ]),
            } as never) as number;
        const small = withImage("https://example.com/a.png");
        // 4,096 tokens at the image rate, plus a few for the text.
        expect(small).toBeGreaterThan(8192);
        expect(small).toBeLessThan(8300);
        expect(
            withImage(`data:image/png;base64,${"A".repeat(1_000_000)}`),
        ).toBe(small);
    });

    it.each(["aws", "google", "community"])(
        "sizes a text model served by %s like any other",
        (provider) => {
            expect(
                textAttemptCost(model({ provider } as never), {
                    messages: messages("hi"),
                    max_tokens: 500,
                }),
            ).toBe(500);
        },
    );

    it("sets aside at least the token cost of a model that also bills other charges", () => {
        expect(
            textAttemptCost(
                model({
                    cost: { completionTextTokens: 1, completionImageTokens: 1 },
                }),
                { messages: messages("hi") },
            ),
        ).toEqual({ atLeast: ASSUMED_OUTPUT_TOKENS });
        expect(
            textAttemptCost(model({ billing: {} } as never), {
                messages: messages("hi"),
            }),
        ).toEqual({ atLeast: ASSUMED_OUTPUT_TOKENS });
    });

    it("has no known cost when the model bills nothing by the token", () => {
        expect(
            textAttemptCost(model({ cost: {} }), { messages: messages("hi") }),
        ).toBeUndefined();
    });
});

describe("text requests through the gateway", () => {
    const definition = getRegistryModelDefinition(TEXT_MODEL);
    const holdEnv = () =>
        withInlineGenerationCoordinator({
            ...env,
            AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
        });
    const request = (overrides: Record<string, unknown> = {}) => ({
        model: TEXT_MODEL,
        max_tokens: 10_000,
        messages: [{ role: "user", content: crypto.randomUUID() }],
        ...overrides,
    });
    const holdFor = (body: Record<string, unknown>) =>
        textAttemptCost(definition, body as never) as number;

    /** Counts provider dispatches; Tinybird and catalog lookups are not provider calls. */
    function mockProvider(
        answer: (body: Record<string, number>) => Promise<Response>,
    ) {
        const dispatched: Record<string, number>[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                if (!request.headers.get("x-portkey-azure-resource-name"))
                    return Response.json({ data: [] });
                const body = (await request.json()) as Record<string, number>;
                dispatched.push(body);
                return answer(body);
            },
        );
        return dispatched;
    }

    const usage = (completionTokens: number) => ({
        prompt_tokens: 10,
        completion_tokens: completionTokens,
        total_tokens: 10 + completionTokens,
    });
    const completion = (completionTokens: number) =>
        Response.json({
            id: "held",
            object: "chat.completion",
            model: TEXT_MODEL,
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                },
            ],
            usage: usage(completionTokens),
        });
    /** The worst case for a hold: the answer uses its whole token limit. */
    const wholeLimit = (body: Record<string, number>) =>
        completion(body.max_completion_tokens ?? body.max_tokens);

    async function chat(
        key: string,
        body: Record<string, unknown>,
        bindings = holdEnv(),
    ) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            }),
            bindings,
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        return { status: response.status, headers: response.headers, text };
    }

    it("refuses restricted Quest funds using the wallet loaded with the key", async () => {
        const { key, userId } = await account({ tier: 5 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const dispatched = mockProvider(async () => completion(1));
        const prepare = vi.spyOn(env.DB, "prepare");
        const result = await chat(key, request());
        expect(result.text).toMatch(/Quest/i);
        expect(dispatched).toHaveLength(0);
        const queries = prepare.mock.calls.map(([sql]) => sql);
        expect(queries.some((sql) => sql.includes('from "apikey"'))).toBe(true);
        expect(
            queries.some((sql) =>
                sql.includes(
                    'select "tier_balance", "pack_balance", "quest_pollen_restricted" from "user"',
                ),
            ),
        ).toBe(false);
    });

    it("sends none of 100 unaffordable prompts to a provider", async () => {
        const prompt = () =>
            request({
                messages: [
                    {
                        role: "user",
                        content: `${crypto.randomUUID()} ${"x".repeat(300_000)}`,
                    },
                ],
            });
        const tier = holdFor(prompt()) / 2;
        const { key, userId } = await account({ tier });
        const dispatched = mockProvider(async () => completion(1));
        const results = await Promise.all(
            Array.from({ length: 100 }, () => chat(key, prompt())),
        );
        // A chat caller gets the refusal as the answer, never a provider call.
        expect(results.filter(({ text }) => REFUSED.test(text))).toHaveLength(
            100,
        );
        expect(dispatched).toHaveLength(0);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: tier,
        });
        expect(await heldTotal(userId)).toBe(0);
    }, 30_000); // 100 large concurrent requests can exceed the default on CI runners.

    it("sets aside a huge prompt's size even when a search option makes its cost open-ended", async () => {
        const prompt = request({
            web_search_options: { search_context_size: "low" },
            messages: [
                {
                    role: "user",
                    content: `${crypto.randomUUID()} ${"x".repeat(300_000)}`,
                },
            ],
        });
        const { atLeast } = textAttemptCost(definition, prompt) as {
            atLeast: number;
        };
        const tier = atLeast / 2;
        const { key, userId } = await account({ tier });
        const dispatched = mockProvider(async () => completion(1));
        const result = await chat(key, prompt);
        expect(result.text).toMatch(REFUSED);
        expect(dispatched).toHaveLength(0);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: tier,
        });
    });

    const questRequest = () =>
        request({ response_format: { type: "json_object" } });
    const authReads = (sql: string) =>
        sql.includes('from "apikey" inner join "user"');

    it("answers different refused prompts on a warm key with zero D1 calls or provider dispatches", async () => {
        const { key, userId } = await account({ tier: 1 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const dispatched = mockProvider(async () => completion(1));
        const first = await chat(key, questRequest());
        expect(JSON.parse(first.text).error.code).toBe(
            "QUEST_POLLEN_RESTRICTED",
        );
        const prepare = vi.spyOn(env.DB, "prepare");
        const batch = vi.spyOn(env.DB, "batch");
        const retries = [
            await chat(key, questRequest()),
            ...(await Promise.all(
                Array.from({ length: 4 }, () => chat(key, questRequest())),
            )),
        ];
        expect(retries.map((r) => JSON.parse(r.text).error.code)).toEqual(
            Array(5).fill("QUEST_POLLEN_RESTRICTED"),
        );
        expect(prepare).not.toHaveBeenCalled();
        expect(batch).not.toHaveBeenCalled();
        expect(dispatched).toHaveLength(0);
    });

    it("honors the first pack purchase when the original five seconds expire", async () => {
        const { key, userId } = await account({ tier: 1 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const dispatched = mockProvider(async () => completion(1));
        expect((await chat(key, questRequest())).status).toBe(402);
        await buyPack(userId, 2);
        await db
            .update(userTable)
            .set({
                packBalance: 2,
                lastPackPollen: 2,
                questPollenRestricted: false,
            })
            .where(eq(userTable.id, userId));
        clock.mockReturnValue(start + 4500);
        expect((await chat(key, questRequest())).status).toBe(402);
        clock.mockReturnValue(start + 5001);
        expect(
            JSON.parse((await chat(key, questRequest())).text).choices[0]
                .message.content,
        ).toBe("ok");
        expect(dispatched).toHaveLength(1);
    });

    it.each([
        "pack buyer",
        "auto top-up",
        "past auto top-up",
        "pending checkout",
        "historical Polar buyer",
        "x402 prepaid key",
        "positive paid balance",
        "last pack recorded",
        "ordinary empty wallet",
    ])(
        "keeps independent authentication for a %s after a refusal",
        async (kind) => {
            const { key, userId } = await account({});
            await db
                .update(userTable)
                .set({
                    questPollenRestricted: kind !== "ordinary empty wallet",
                    autoTopUpEnabled: kind === "auto top-up",
                    packBalance:
                        kind === "positive paid balance" ? 0.00000001 : 0,
                    lastPackPollen: kind === "last pack recorded" ? 2 : null,
                    stripeCustomerId:
                        kind === "pending checkout"
                            ? crypto.randomUUID()
                            : null,
                })
                .where(eq(userTable.id, userId));
            if (kind === "x402 prepaid key")
                await db.run(sql`UPDATE apikey SET metadata = json_set(
                    COALESCE(metadata, '{}'), '$.createdVia', 'x402') WHERE user_id = ${userId}`);
            if (kind === "pack buyer") await buyPack(userId, 1);
            if (kind === "past auto top-up")
                await db.run(sql`
                    INSERT INTO stripe_auto_top_up_attempt
                        (id, user_id, amount_usd, status)
                    VALUES (${crypto.randomUUID()}, ${userId}, 2, 'paid')`);
            if (kind === "historical Polar buyer")
                await db.run(sql`
                INSERT INTO polar_checkout_credits
                    (order_id, event_id, event_type, user_id, pollen_credited, polar_created_at)
                VALUES (${crypto.randomUUID()}, ${crypto.randomUUID()}, 'order.paid', ${userId}, 1, 1)`);
            const first = await chat(key, questRequest());
            expect(JSON.parse(first.text).error.code).toBe(
                kind === "ordinary empty wallet"
                    ? "INSUFFICIENT_BALANCE"
                    : "QUEST_POLLEN_RESTRICTED",
            );
            const prepare = vi.spyOn(env.DB, "prepare");
            const responses = await Promise.all([
                chat(key, questRequest()),
                chat(key, questRequest()),
            ]);
            expect(responses.map((r) => r.status)).toEqual([402, 402]);
            expect(
                prepare.mock.calls.filter(([sql]) => authReads(sql)),
            ).toHaveLength(2);
        },
    );

    it("keeps a revoked key out and independently serves a funded caller during the refusal window", async () => {
        const refused = await account({ tier: 1 });
        const funded = await account({ pack: 1 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, refused.userId));
        const dispatched = mockProvider(async () => completion(1));
        expect((await chat(refused.key, questRequest())).status).toBe(402);
        await db.run(
            sql`UPDATE apikey SET enabled = 0 WHERE id = ${refused.id}`,
        );
        const [revoked, accepted] = await Promise.all([
            chat(refused.key, questRequest()),
            chat(funded.key, request()),
        ]);
        expect(revoked.status).toBe(402);
        const fresh = await chat(refused.key, request({ max_tokens: 10 }));
        expect(fresh.status).toBe(401);
        expect(JSON.parse(accepted.text).choices[0].message.content).toBe("ok");
        expect(dispatched).toHaveLength(1);
    });

    it("expires the refusal window even when the key keeps retrying", async () => {
        const { key, userId } = await account({});
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        expect((await chat(key, questRequest())).status).toBe(402);
        clock.mockReturnValue(start + 4500);
        expect((await chat(key, questRequest())).status).toBe(402);
        clock.mockReturnValue(start + 5001);
        const prepare = vi.spyOn(env.DB, "prepare");
        await Promise.all([
            chat(key, questRequest()),
            chat(key, questRequest()),
        ]);
        expect(
            prepare.mock.calls.filter(([sql]) => authReads(sql)),
        ).toHaveLength(2);
    });

    it("authenticates again to serve an existing public chat result", async () => {
        const refused = await account({});
        const funded = await account({ pack: 1 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, refused.userId));
        const dispatched = mockProvider(async () => completion(1));
        expect((await chat(refused.key, questRequest())).status).toBe(402);
        const body = questRequest();
        expect(
            JSON.parse((await chat(funded.key, body)).text).choices[0].message
                .content,
        ).toBe("ok");
        const result = await chat(refused.key, body);
        expect(result.headers.get("X-Cache")).toBe("HIT");
        expect(JSON.parse(result.text).choices[0].message.content).toBe("ok");
        expect(dispatched).toHaveLength(1);
    });

    it.each([false, true])(
        "preserves the chat notice on a warm refusal (stream=%s)",
        async (stream) => {
            const { key, userId } = await account({});
            await db
                .update(userTable)
                .set({ questPollenRestricted: true })
                .where(eq(userTable.id, userId));
            const body = () => request({ stream });
            const first = await chat(key, body());
            expect(first.status).toBe(200);
            const prepare = vi.spyOn(env.DB, "prepare");
            const warm = await chat(key, body());
            expect(warm.status).toBe(200);
            expect(warm.text).toContain("Quest balance is locked");
            expect(warm.headers.get("content-type")).toContain(
                stream ? "text/event-stream" : "application/json",
            );
            expect(prepare).not.toHaveBeenCalled();
        },
    );

    it("serves a cheaper chat on the same restricted key when earned paid balance covers it", async () => {
        const { key, userId } = await account({ tier: 1 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const dispatched = mockProvider(async () => completion(1));
        expect((await chat(key, questRequest())).status).toBe(402);
        const cheap = request({ max_tokens: 10 });
        await db
            .update(userTable)
            .set({ packBalance: holdFor(cheap) * 2 })
            .where(eq(userTable.id, userId));
        const [expensive, affordable] = await Promise.all([
            chat(key, questRequest()),
            chat(key, cheap),
        ]);
        expect(JSON.parse(expensive.text).error.code).toBe(
            "QUEST_POLLEN_RESTRICTED",
        );
        expect(JSON.parse(affordable.text).choices[0].message.content).toBe(
            "ok",
        );
        expect(dispatched).toHaveLength(1);
    });

    it("starts only as many simultaneous calls as the balance covers", async () => {
        const tier = holdFor(request()) * 5.5;
        // Topped up, so the request limit cannot be what refuses.
        const { key, userId } = await account({ tier, bought: 2 });
        const total = 20;
        let refused = 0;
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const dispatched = mockProvider(async (body) => {
            if (dispatched.length + refused >= total) release();
            await gate;
            return wholeLimit(body);
        });
        const results = await Promise.all(
            Array.from({ length: total }, () =>
                chat(key, request()).then((result) => {
                    if (REFUSED.test(result.text)) {
                        refused++;
                        if (dispatched.length + refused >= total) release();
                    }
                    return result;
                }),
            ),
        );
        expect(dispatched).toHaveLength(5);
        const isRefusal = (text: string) => REFUSED.test(text);
        expect(results.filter(({ text }) => !isRefusal(text))).toHaveLength(5);
        expect(results.filter(({ text }) => isRefusal(text))).toHaveLength(15);
        expect(await heldTotal(userId)).toBe(0);
        const { tierBalance } = await getUserBalance(db, userId);
        expect(tierBalance).toBeGreaterThanOrEqual(0);
        expect(tierBalance).toBeLessThan(tier);
    });

    it.each([
        ["never topped up", undefined, UNPAID_REQUESTS_AT_ONCE],
        ["topped up", 2, 8],
    ])(
        "runs a burst of 8 on an account that has %s up to its request limit",
        async (_name, bought, started) => {
            const { key, userId } = await account({
                tier: holdFor(request()) * 20,
                bought,
            });
            const total = 8;
            let refused = 0;
            let release = () => {};
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const dispatched = mockProvider(async () => {
                if (dispatched.length + refused >= total) release();
                await gate;
                return completion(5);
            });
            const results = await Promise.all(
                Array.from({ length: total }, () =>
                    chat(key, request()).then((result) => {
                        if (result.status !== 200) {
                            refused++;
                            if (dispatched.length + refused >= total) release();
                        }
                        return result;
                    }),
                ),
            );
            expect(dispatched).toHaveLength(started);
            const limited = results.filter(({ status }) => status === 429);
            expect(limited).toHaveLength(total - started);
            for (const { text } of limited) {
                const { error } = JSON.parse(text);
                expect(error.code).toBe("CONCURRENCY_LIMIT");
                expect(error.message).toContain(
                    `This account is at its limit of ${UNPAID_REQUESTS_AT_ONCE} concurrent paid requests. Wait for one to finish,`,
                );
                expect(error.fixUrl).toContain(
                    "/top-up?ref=agent_concurrency_limit",
                );
            }
            expect(await heldTotal(userId)).toBe(0);
        },
    );

    it("runs a joined chat on the eligible account after the owner hits its limit", async () => {
        const owner = await account({ tier: 10 });
        const joiner = await account({ tier: 10, bought: 2 });
        for (let i = 0; i < UNPAID_REQUESTS_AT_ONCE; i++) {
            expect(
                await reserveWalletHold(db, hold(owner.userId, "tier", 0.01)),
            ).toBe(true);
        }
        const body = request();
        const dispatched = mockProvider(async () => completion(5));
        const namespace = env.GENERATION_COORDINATOR;
        const existing = new Set(
            (await listDurableObjectIds(namespace)).map(String),
        );
        // Delay the owner's alarm until both requests are waiting on the same job.
        const clock = vi
            .spyOn(Date, "now")
            .mockReturnValue(Date.now() + 60_000);
        const first = chat(owner.key, body, env);
        const stub = await vi.waitFor(async () => {
            const id = (await listDurableObjectIds(namespace)).find(
                (id) => !existing.has(String(id)),
            );
            if (!id) throw new Error("Owner has not reached the coordinator");
            const stub = namespace.get(id);
            expect(
                await runInDurableObject(
                    stub,
                    (coordinator) => Reflect.get(coordinator, "waiters").size,
                ),
            ).toBe(1);
            return stub;
        });
        const second = chat(joiner.key, body, env);
        await vi.waitFor(async () => {
            expect(
                await runInDurableObject(
                    stub,
                    (coordinator) => Reflect.get(coordinator, "waiters").size,
                ),
            ).toBe(2);
        });
        clock.mockRestore();
        await runDurableObjectAlarm(stub);
        const [refused, served] = await Promise.all([first, second]);
        expect(refused.status).toBe(429);
        expect(JSON.parse(refused.text).error.code).toBe("CONCURRENCY_LIMIT");
        expect(served.status, served.text).toBe(200);
        expect(refused.headers.get("retry-after")).toBe("2");
        expect(dispatched).toHaveLength(1);
    });

    it("sends the provider no answer limit the request did not set", async () => {
        const body = request({ max_tokens: undefined });
        const { key } = await account({ tier: holdFor(body) * 2 });
        const dispatched = mockProvider(async () => completion(5));
        const result = await chat(key, body);
        expect(result.status, result.text).toBe(200);
        expect(dispatched[0]).not.toHaveProperty("max_tokens");
        expect(dispatched[0]).not.toHaveProperty("max_completion_tokens");
    });

    it("keeps the primary wallet hold and key budget when a pricier catalog fallback serves", async () => {
        const model = "openai/gpt-4o-mini";
        const body = request({ model });
        const primary = getRegistryModelDefinition(model);
        const estimate = textAttemptCost(
            primary,
            CreateChatCompletionRequestSchema.parse(body),
        ) as number;
        const funds = Math.ceil(estimate * 1e8) / 1e8;
        const { key, userId, id } = await createTestApiKey({
            user: { packBalance: funds },
            pollenBudget: funds,
        });
        const deduct = vi.spyOn(billing, "handleBalanceDeduction");
        const holds: { id: string; amount: number }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                if (!req.url.includes("/chat/completions"))
                    return Response.json({ data: [] });
                const held = await db.get<{ id: string; amount: number }>(sql`
                    SELECT id, amount FROM wallet_hold WHERE user_id = ${userId}`);
                if (held) holds.push(held);
                if (new URL(req.url).hostname === "api.openai.com")
                    return Response.json(
                        { error: { message: "Unavailable" } },
                        { status: 503 },
                    );
                return completion(1000);
            },
        );
        const result = await chat(key, body, {
            ...holdEnv(),
            OPENAI_API_KEY: "test-openai",
            OPENROUTER_API_KEY: "test-openrouter",
        });
        expect(result.status, result.text).toBe(200);
        expect(holds, result.text).toHaveLength(2);
        expect(holds[0].amount).toBe(funds);
        expect(holds[1]).toEqual(holds[0]);
        expect(deduct).toHaveBeenCalledWith(
            expect.objectContaining({
                walletHoldId: holds[0].id,
                isBilledUsage: true,
            }),
        );
        const price =
            10 * (primary.cost.promptTextTokens ?? 0) +
            1000 * (primary.cost.completionTextTokens ?? 0);
        expect((await getUserBalance(db, userId)).packBalance).toBeCloseTo(
            funds - price,
            8,
        );
        const budget = await db.get<{ remaining: number }>(sql`
            SELECT pollen_balance AS remaining FROM apikey WHERE id = ${id}`);
        expect(budget?.remaining).toBeCloseTo(funds - price, 8);
        expect(await heldTotal(userId)).toBe(0);
    });

    it("gives a failed attempt's money back in time for the fallback", async () => {
        const body = request({ model: `${TEXT_MODEL},${TEXT_MODEL}` });
        // Enough for one hold, never two at once.
        const { key, userId } = await account({ tier: holdFor(body) * 1.5 });
        const dispatched = mockProvider(async (answered) => {
            if (dispatched.length === 1) throw new TypeError("fetch failed");
            return wholeLimit(answered);
        });
        const result = await chat(key, body);
        expect(result.status, result.text).toBe(200);
        expect(dispatched).toHaveLength(2);
        expect(await heldTotal(userId)).toBe(0);
    });

    it("gives everything back when every attempt fails", async () => {
        const tier = holdFor(request()) * 1.5;
        const { key, userId } = await account({ tier });
        mockProvider(async () => {
            throw new TypeError("fetch failed");
        });
        const result = await chat(key, request());
        expect(result.status).toBeGreaterThanOrEqual(500);
        expect(await heldTotal(userId)).toBe(0);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: tier,
        });
    });

    it("settles a streamed answer from its final usage", async () => {
        const body = request({ stream: true });
        const tier = holdFor(body) * 1.5;
        const { key, userId } = await account({ tier });
        const chunk = (data: Record<string, unknown>) =>
            `data: ${JSON.stringify({
                id: "held",
                object: "chat.completion.chunk",
                model: TEXT_MODEL,
                ...data,
            })}\n\n`;
        mockProvider(
            async () =>
                new Response(
                    chunk({
                        choices: [
                            {
                                index: 0,
                                delta: { role: "assistant", content: "ok" },
                                finish_reason: "stop",
                            },
                        ],
                    }) +
                        chunk({ choices: [], usage: usage(100) }) +
                        "data: [DONE]\n\n",
                    { headers: { "content-type": "text/event-stream" } },
                ),
        );
        const result = await chat(key, body);
        expect(result.status, result.text).toBe(200);
        expect(result.text).toContain("[DONE]");
        expect(await heldTotal(userId)).toBe(0);
        const { tierBalance } = await getUserBalance(db, userId);
        expect(tierBalance).toBeLessThan(tier);
        expect(tierBalance).toBeGreaterThan(0);
    });

    it("lets the Quest balance pay for a question about an image", async () => {
        const body = request({
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: crypto.randomUUID() },
                        {
                            type: "image_url",
                            image_url: {
                                url: "data:image/png;base64,iVBORw0KGgo=",
                            },
                        },
                    ],
                },
            ],
        });
        const tier = holdFor(body) * 1.5;
        const { key, userId } = await account({ tier });
        const dispatched = mockProvider(async () => completion(5));
        const result = await chat(key, body);
        expect(result.status, result.text).toBe(200);
        expect(dispatched).toHaveLength(1);
        expect(await heldTotal(userId)).toBe(0);
        const { tierBalance } = await getUserBalance(db, userId);
        expect(tierBalance).toBeLessThan(tier);
        expect(tierBalance).toBeGreaterThan(0);
    });

    it.each([
        ["POST", "/v1/chat/completions", false],
        ["POST", "/v1/chat/completions", true],
        ["POST", "/text", false],
        ["POST", "/text", true],
        ["GET", "/text/hello", false],
        ["POST", "/v1/responses", false],
        ["POST", "/v1/responses", true],
        ["POST", "/v1/messages", false],
        ["POST", "/v1/messages", true],
        ["POST", "/alpha/decisions", false],
        ["POST", "/v1/systemone", false],
    ] as const)(
        "sizes %s %s (stream: %s) before it reaches a provider",
        async (method, path, stream) => {
            // Every route sets its text estimate: the route for its entry check
            // and a streamed request's hold, the shared run for its own hold.
            // Without it, the request would take the last of this balance and run.
            const { key } = await account({ tier: 0.00000001 });
            const providerCalls: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
                const url = new Request(input).url;
                // Usage events are not provider calls.
                if (!url.includes("/v0/events")) providerCalls.push(url);
                return new Response("unavailable", { status: 503 });
            });
            const decision =
                path.includes("decisions") || path.includes("systemone");
            const body = decision
                ? {
                      state: "hello",
                      questions: {
                          paid: { type: "noul", instructions: "Is it paid?" },
                      },
                  }
                : path === "/v1/responses"
                  ? { model: TEXT_MODEL, input: "hello" }
                  : path === "/v1/messages"
                    ? {
                          model: TEXT_MODEL,
                          max_tokens: 100,
                          messages: [{ role: "user", content: "hello" }],
                      }
                    : request();
            if (stream) Object.assign(body, { stream: true });
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(
                    `https://gen.pollinations.ai${path}${method === "GET" ? `?model=${TEXT_MODEL}` : ""}`,
                    {
                        method,
                        headers: {
                            authorization: `Bearer ${key}`,
                            "content-type": "application/json",
                        },
                        ...(method === "POST" && {
                            body: JSON.stringify(body),
                        }),
                    },
                ),
                holdEnv(),
                ctx,
            );
            const text = await response.text();
            await waitOnExecutionContext(ctx);
            expect(text).toMatch(REFUSED);
            expect(providerCalls, text).toEqual([]);
        },
    );

    it("holds and charges the Paid balance when there is no Quest balance", async () => {
        const pack = holdFor(request()) * 1.5;
        const { key, userId } = await account({ pack });
        const dispatched = mockProvider(async (body) => {
            // In flight, the hold leaves too little for a second request.
            expect(await heldTotal(userId)).toBeGreaterThan(pack / 2);
            return wholeLimit(body);
        });
        const result = await chat(key, request());
        expect(result.status, result.text).toBe(200);
        expect(dispatched).toHaveLength(1);
        expect(await heldTotal(userId)).toBe(0);
        const balance = await getUserBalance(db, userId);
        expect(balance.tierBalance).toBe(0);
        expect(balance.packBalance).toBeLessThan(pack);
        expect(balance.packBalance).toBeGreaterThanOrEqual(0);
    });
});

describe("priced media and tools", () => {
    /** One request's context; each attempt of a real request shares one. */
    function attemptContext(
        userId: string,
        apiKey?: Record<string, unknown>,
        balances?: Record<string, number>,
    ) {
        const vars: Record<string, unknown> = {
            auth: { user: { id: userId }, apiKey },
            attemptCost: () => 0.04,
            // Sandbox and MCP routes run without the balance middleware.
            ...(balances && { balance: { balanceCheckResult: { balances } } }),
        };
        return {
            env: { ...env },
            var: vars,
            set: (key: string, value: unknown) => {
                vars[key] = value;
            },
        } as unknown as Parameters<typeof reserveAttemptFunds>[0];
    }
    const candidate = { id: "image" } as FallbackCandidate;

    it("reserves fixed prices from one wallet across simultaneous requests", async () => {
        const { userId } = await account({ tier: 0.25, bought: 2 });
        const results = await Promise.allSettled(
            Array.from({ length: 20 }, () =>
                reserveAttemptFunds(attemptContext(userId), candidate),
            ),
        );
        // 6 × 0.04 fits in 0.25; a seventh would not.
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(6);
        expect(
            results.filter((r) => r.status === "rejected").map((r) => r.reason),
        ).toEqual(Array(14).fill(expect.objectContaining({ status: 402 })));
        expect(await heldTotal(userId)).toBeCloseTo(0.24, 8);
    });

    describe("a request whose cost is not known up front", () => {
        const unsized = (
            userId: string,
            balances: { tier: number; pack: number },
        ) => {
            const c = attemptContext(userId, undefined, {
                "v1:meter:tier": balances.tier,
                "v1:meter:pack": balances.pack,
            });
            (c.var as { attemptCost?: unknown }).attemptCost = () => undefined;
            return reserveAttemptFunds(c, candidate);
        };
        const started = (results: PromiseSettledResult<void>[]) =>
            results.filter((r) => r.status === "fulfilled").length;

        it("keeps the usual hold however small the key's budget", async () => {
            const balances = { tier: UNSIZED_HOLD, pack: 0 };
            const { userId } = await account(balances);
            const results = await Promise.allSettled(
                Array.from({ length: 20 }, () => {
                    const c = attemptContext(
                        userId,
                        { pollenBalance: 0.001 },
                        {
                            "v1:meter:tier": balances.tier,
                            "v1:meter:pack": balances.pack,
                        },
                    );
                    (c.var as { attemptCost?: unknown }).attemptCost = () =>
                        undefined;
                    return reserveAttemptFunds(c, candidate);
                }),
            );
            expect(started(results)).toBe(1);
        });

        it("runs one at a time on a Quest balance smaller than the hold, the whole balance set aside", async () => {
            const balances = { tier: 0.1, pack: 0 };
            const { userId } = await account(balances);
            const results = await Promise.allSettled(
                Array.from({ length: 20 }, () => unsized(userId, balances)),
            );
            expect(started(results)).toBe(1);
            expect(await heldTotal(userId)).toBeCloseTo(0.1, 8);
        });

        it("runs as many at once as the balance has holds for, Quest or Paid", async () => {
            for (const balances of [
                { tier: 4 * UNSIZED_HOLD, pack: 0 },
                { tier: 0, pack: 4 * UNSIZED_HOLD },
            ]) {
                const { userId } = await account(balances);
                const results = await Promise.allSettled(
                    Array.from({ length: 20 }, () => unsized(userId, balances)),
                );
                expect(started(results)).toBe(4);
                expect(
                    results
                        .filter((r) => r.status === "rejected")
                        .map((r) => r.reason),
                ).toEqual(
                    Array(16).fill(expect.objectContaining({ status: 402 })),
                );
            }
        });

        it("sets aside a known least cost, or the usual hold when that is more", async () => {
            for (const [atLeast, held] of [
                [0.6, 0.6],
                [0.1, UNSIZED_HOLD],
            ]) {
                const { userId } = await account({ pack: 1 });
                const c = attemptContext(userId, undefined, {
                    "v1:meter:tier": 0,
                    "v1:meter:pack": 1,
                });
                (c.var as { attemptCost?: unknown }).attemptCost = () => ({
                    atLeast,
                });
                await reserveAttemptFunds(c, candidate);
                expect(await heldTotal(userId)).toBeCloseTo(held, 8);
            }
        });

        it("takes the last of a smaller balance only when it covers the least cost", async () => {
            const balances = { "v1:meter:tier": 0.1, "v1:meter:pack": 0 };
            for (const [atLeast, held] of [
                [0.2, 0],
                [0.05, 0.1],
            ]) {
                const { userId } = await account({ tier: 0.1 });
                const c = attemptContext(userId, undefined, balances);
                (c.var as { attemptCost?: unknown }).attemptCost = () => ({
                    atLeast,
                });
                const result = await reserveAttemptFunds(c, candidate).catch(
                    (error) => error,
                );
                if (!held) expect(result).toMatchObject({ status: 402 });
                expect(await heldTotal(userId)).toBeCloseTo(held, 8);
            }
        });

        it("uses a balance that covers the hold before the last of a smaller one", async () => {
            const balances = { tier: 0.01, pack: 2 * UNSIZED_HOLD };
            const { userId } = await account(balances);
            await unsized(userId, balances);
            const row = await db.get<{ bucket: string }>(sql`
                SELECT bucket FROM wallet_hold WHERE user_id = ${userId}`);
            expect(row?.bucket).toBe("pack");
        });
    });

    it("skips a bucket the admitted balance cannot cover without asking D1", async () => {
        const { userId } = await account({ pack: 1 });
        const prepare = vi.spyOn(env.DB, "prepare");
        await reserveAttemptFunds(
            attemptContext(userId, undefined, {
                "v1:meter:tier": 0,
                "v1:meter:pack": 1,
            }),
            candidate,
        );
        const inserts = prepare.mock.calls.filter(([query]) =>
            query.includes("INSERT INTO wallet_hold"),
        );
        expect(inserts).toHaveLength(1);
        expect(await heldTotal(userId)).toBeCloseTo(0.04, 8);
    });

    it("holds the app fee along with the price", async () => {
        const { userId } = await account({ tier: 0.25 });
        await reserveAttemptFunds(
            attemptContext(userId, { byopMarkupApplies: true }),
            candidate,
        );
        const held = await heldTotal(userId);
        expect(held).toBeGreaterThan(0.04);
        expect(held).toBeCloseTo(withByopMarkup(0.04, true), 8);
    });

    it("prices speech by its characters and leaves reference audio unpriced", () => {
        const speech = {
            category: "audio",
            provider: "azure",
            priceMultiplier: 1,
            cost: { completionAudioTokens: 0.001 },
        } as ModelDefinition;
        expect(audioAttemptCost(speech, { input: "x".repeat(1000) })).toBe(1);
        expect(
            audioAttemptCost(speech, {
                input: "hi",
                reference_audio: "https://a",
            }),
        ).toBeUndefined();
    });

    describe("speech through the gateway", () => {
        const definition = getRegistryModelDefinition(SPEECH_MODEL);
        const speechEnv = withInlineGenerationCoordinator({
            ...env,
            AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
        });
        /** Resolves once per call the speech provider receives. */
        function mockSpeechProvider() {
            const calls: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const { url } = new Request(input, init);
                    if (!url.includes("/audio/speech"))
                        return Response.json({ data: [] });
                    calls.push(url);
                    return new Response(new Uint8Array([1, 2, 3]), {
                        headers: { "content-type": "audio/mpeg" },
                    });
                },
            );
            return calls;
        }
        async function speak(key: string, input: string) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request("https://gen.pollinations.ai/v1/audio/speech", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({ model: SPEECH_MODEL, input }),
                }),
                speechEnv,
                ctx,
            );
            const body = await response.arrayBuffer();
            await waitOnExecutionContext(ctx);
            return { status: response.status, bytes: body.byteLength };
        }

        it("refuses speech that costs more than the balance before calling the provider", async () => {
            const input = `${crypto.randomUUID()} ${"x".repeat(9_000)}`;
            const tier =
                (audioAttemptCost(definition, { input }) as number) / 2;
            const { key, userId } = await account({ tier });
            const calls = mockSpeechProvider();
            expect((await speak(key, input)).status).toBe(402);
            expect(calls).toHaveLength(0);
            expect(await getUserBalance(db, userId)).toMatchObject({
                tierBalance: tier,
            });
            expect(await heldTotal(userId)).toBe(0);
        });

        it("runs and debits two identical simultaneous requests once", async () => {
            const input = `${crypto.randomUUID()} hello`;
            const price = audioAttemptCost(definition, { input }) as number;
            const tier = price * 10;
            const { key, userId } = await account({ tier });
            const calls = mockSpeechProvider();
            const results = await Promise.all([
                speak(key, input),
                speak(key, input),
            ]);
            expect(results).toEqual([
                { status: 200, bytes: 3 },
                { status: 200, bytes: 3 },
            ]);
            expect(calls).toHaveLength(1);
            expect(await heldTotal(userId)).toBe(0);
            const { tierBalance } = await getUserBalance(db, userId);
            expect(tierBalance).toBeCloseTo(tier - price, 8);
        });
    });
});
