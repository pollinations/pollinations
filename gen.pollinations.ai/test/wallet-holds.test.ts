import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    getWalletAvailability,
    releaseWalletHold,
    reserveWalletHold,
    settleWalletHold,
} from "@shared/billing/wallet-holds.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FallbackCandidate } from "../src/fallback.ts";
import worker from "../src/index.ts";
import {
    audioAttemptCost,
    DEFAULT_OUTPUT_LIMIT,
    reserveAttemptFunds,
    textAttemptCost,
} from "../src/utils/wallet-hold.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

const db = drizzle(env.DB);
const CHEAP = "openai/gpt-5.4-nano";
const EXPENSIVE = "openai/gpt-6.2-sol";

afterEach(() => vi.restoreAllMocks());

async function questAccount(tierBalance = 0.25) {
    return createTestApiKey({
        expiresIn: 600,
        user: { tierBalance, packBalance: 0 },
    });
}

async function openHolds(userId: string) {
    const row = await db.get<{ open: number; charged: number }>(sql`
        SELECT
            COALESCE(SUM(CASE WHEN charged IS NULL THEN amount END), 0) AS open,
            COALESCE(SUM(charged), 0) AS charged
        FROM wallet_hold WHERE user_id = ${userId}`);
    return row ?? { open: 0, charged: 0 };
}

describe("wallet hold ledger", () => {
    it("admits only the holds one balance can pay, however many arrive at once", async () => {
        const { userId } = await questAccount();
        const results = await Promise.all(
            Array.from({ length: 100 }, () =>
                reserveWalletHold(db, {
                    id: crypto.randomUUID(),
                    userId,
                    bucket: "tier",
                    amount: 0.01,
                }),
            ),
        );
        expect(results.filter(Boolean)).toHaveLength(25);
        expect(await getWalletAvailability(db, userId)).toEqual({
            tier: 0,
            pack: 0,
        });
    });

    it("settles once, releases unused funds and keeps Quest and Paid apart", async () => {
        const { userId } = await createTestApiKey({
            user: { tierBalance: 1, packBalance: 2 },
        });
        const held = { userId, bucket: "pack" as const, amount: 1.5 };
        const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
        expect(await reserveWalletHold(db, { ...held, id: first })).toBe(true);
        expect(await reserveWalletHold(db, { ...held, id: second })).toBe(
            false,
        );
        expect(await getWalletAvailability(db, userId)).toEqual({
            tier: 1,
            pack: 0.5,
        });

        expect(await settleWalletHold(db, userId, first, 0.4)).toMatchObject({
            bucket: "pack",
            held: 1.5,
            packBalance: 1.6,
        });
        expect(await settleWalletHold(db, userId, first, 0.4)).toBeUndefined();
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 1,
            packBalance: 1.6,
        });

        const quest = crypto.randomUUID();
        await reserveWalletHold(db, {
            id: quest,
            userId,
            bucket: "tier",
            amount: 1,
        });
        await releaseWalletHold(db, userId, quest);
        expect(await getWalletAvailability(db, userId)).toEqual({
            tier: 1,
            pack: 1.6,
        });
    });

    it("never reserves a restricted Quest balance", async () => {
        const { userId } = await questAccount(5);
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        expect(
            await reserveWalletHold(db, {
                id: crypto.randomUUID(),
                userId,
                bucket: "tier",
                amount: 0.01,
            }),
        ).toBe(false);
    });
});

describe("text attempt cost", () => {
    const messages = (content: string | unknown[]) => [
        { role: "user", content },
    ];

    it("prices the attack request's input alone above a 0.25 Quest wallet", () => {
        const cost = textAttemptCost(getRegistryModelDefinition(EXPENSIVE), {
            messages: messages("x".repeat(900_000)),
            max_tokens: 1,
        });
        expect(cost?.fixed).toBeGreaterThan(3.6);
    });

    it("keeps the caller's answer limit and adds the default only when none is set", () => {
        const definition = getRegistryModelDefinition(CHEAP);
        expect(
            textAttemptCost(definition, {
                messages: messages("hi"),
                max_tokens: 500,
            })?.maxOutputTokens,
        ).toBeUndefined();
        const open = textAttemptCost(definition, { messages: messages("hi") });
        expect(open?.maxOutputTokens).toBe(DEFAULT_OUTPUT_LIMIT);
        // 16,384 answer tokens at $1.25 per million plus the question.
        expect(open?.fixed).toBeCloseTo(0.0213, 3);
    });

    it.each([
        [
            "image input",
            {
                messages: messages([
                    { type: "image_url", image_url: { url: "x" } },
                ]),
            },
        ],
        ["web search", { messages: messages("hi"), web_search_options: {} }],
        [
            "built-in tools",
            { messages: messages("hi"), tools: [{ type: "web_search" }] },
        ],
    ])("has no bound with %s", (_, request) => {
        expect(
            textAttemptCost(
                getRegistryModelDefinition(CHEAP),
                request as never,
            ),
        ).toBeUndefined();
    });
});

describe("Quest text exposure", () => {
    const holdEnv = () =>
        withInlineGenerationCoordinator({
            ...env,
            WALLET_HOLDS: "on",
            QUEST_SPENDING_PAUSED: undefined,
            AZURE_MYCELI_PROD_API_KEY: "test_azure_key",
        });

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

    const completion = (completionTokens: number) =>
        Response.json({
            id: "held",
            object: "chat.completion",
            model: CHEAP,
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "ok" },
                    finish_reason: "stop",
                },
            ],
            usage: {
                prompt_tokens: 10,
                completion_tokens: completionTokens,
                total_tokens: 10 + completionTokens,
            },
        });

    async function chat(key: string, body: Record<string, unknown>) {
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
            holdEnv(),
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        return { status: response.status, text };
    }

    it("sends none of 100 unaffordable prompts to a provider", async () => {
        const { key, userId } = await questAccount();
        const dispatched = mockProvider(async () => completion(1));
        const results = await Promise.all(
            Array.from({ length: 100 }, () =>
                chat(key, {
                    model: EXPENSIVE,
                    messages: [
                        {
                            role: "user",
                            content: `${crypto.randomUUID()} ${"x".repeat(300_000)}`,
                        },
                    ],
                }),
            ),
        );
        expect(results.map(({ status }) => status)).toEqual(
            Array(100).fill(402),
        );
        expect(dispatched).toHaveLength(0);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 0.25,
        });
        expect(await openHolds(userId)).toEqual({ open: 0, charged: 0 });
    });

    it("keeps simultaneous affordable calls within the balance even when each uses its whole limit", async () => {
        const { key, userId } = await questAccount();
        const total = 20;
        let refused = 0;
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const dispatched = mockProvider(async (body) => {
            if (dispatched.length + refused >= total) release();
            await gate;
            // The worst case: every attempt bills its entire output limit.
            return completion(body.max_completion_tokens ?? body.max_tokens);
        });
        const results = await Promise.all(
            Array.from({ length: total }, () =>
                chat(key, {
                    model: CHEAP,
                    max_tokens: 10_000,
                    messages: [{ role: "user", content: crypto.randomUUID() }],
                }).then((result) => {
                    if (result.status !== 200) {
                        refused++;
                        if (dispatched.length + refused >= total) release();
                    }
                    return result;
                }),
            ),
        );
        // About 18 holds of $0.0134 fit in $0.25; the rest are refused.
        expect(dispatched.length).toBeGreaterThan(1);
        expect(dispatched.length).toBeLessThan(total);
        expect(results.filter(({ status }) => status === 200).length).toBe(
            dispatched.length,
        );
        const { open, charged } = await openHolds(userId);
        expect(open).toBe(0);
        expect(charged).toBeLessThanOrEqual(0.25);
        const { tierBalance } = await getUserBalance(db, userId);
        expect(tierBalance).toBeGreaterThanOrEqual(0);
        expect(tierBalance).toBeCloseTo(0.25 - charged, 8);
    });

    it("sends the default answer limit when the request sets none", async () => {
        const { key } = await questAccount();
        const dispatched = mockProvider(async () => completion(5));
        const result = await chat(key, {
            model: CHEAP,
            messages: [{ role: "user", content: crypto.randomUUID() }],
        });
        expect(result.status, result.text).toBe(200);
        expect(
            dispatched[0].max_completion_tokens ?? dispatched[0].max_tokens,
        ).toBe(DEFAULT_OUTPUT_LIMIT);
    });

    it("gives a failed attempt's money back and stays within the balance across fallbacks and keys", async () => {
        const first = await questAccount();
        const second = await createTestApiKey({
            userId: first.userId,
            expiresIn: 600,
        });
        let calls = 0;
        mockProvider(async (body) => {
            calls++;
            if (calls === 1) throw new TypeError("fetch failed");
            return completion(body.max_completion_tokens ?? body.max_tokens);
        });
        const request = () => ({
            model: `${CHEAP},${CHEAP}`,
            max_tokens: 50_000,
            messages: [{ role: "user", content: crypto.randomUUID() }],
        });
        const firstResult = await chat(first.key, request());
        expect(firstResult.status, firstResult.text).toBe(200);
        // The failed primary's hold went back; only the fallback was charged.
        expect(await openHolds(first.userId)).toMatchObject({ open: 0 });

        await chat(second.key, request());
        const { open, charged } = await openHolds(first.userId);
        expect(open + charged).toBeLessThanOrEqual(0.25);
        expect(
            (await getWalletAvailability(db, first.userId)).tier,
        ).toBeGreaterThanOrEqual(0);
    });
});

describe("priced media and tools", () => {
    it("reserves fixed prices one wallet at a time across simultaneous attempts", async () => {
        const { userId } = await questAccount();
        const vars: Record<string, unknown> = {
            auth: { user: { id: userId } },
            attemptCost: () => ({ fixed: 0.04 }),
        };
        const c = {
            env: { ...env, WALLET_HOLDS: "on" },
            var: vars,
            set: (key: string, value: unknown) => {
                vars[key] = value;
            },
        } as unknown as Parameters<typeof reserveAttemptFunds>[0];
        const results = await Promise.allSettled(
            Array.from({ length: 20 }, () =>
                reserveAttemptFunds(c, {
                    id: "image",
                } as FallbackCandidate),
            ),
        );
        // 6 × 0.04 fits in 0.25; a seventh would not.
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(6);
        expect(
            results.filter((r) => r.status === "rejected").map((r) => r.reason),
        ).toEqual(Array(14).fill(expect.objectContaining({ status: 402 })));
        expect((await openHolds(userId)).open).toBeCloseTo(0.24, 8);
    });

    it("prices speech by its characters and leaves reference audio unbounded", () => {
        const tts = getRegistryModelDefinition("openai/tts-1-hd");
        const cost = audioAttemptCost(tts, { input: "x".repeat(10_000) });
        expect(cost).toEqual({ fixed: expect.any(Number) });
        expect((cost as { fixed: number }).fixed).toBeGreaterThan(0.25);
        expect(
            audioAttemptCost(tts, {
                input: "hi",
                reference_audio: "https://a",
            }),
        ).toBeUndefined();
    });

    it("refuses Quest speech that costs more than the balance before calling the provider", async () => {
        const { key, userId } = await questAccount();
        const providerCalls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const request = new Request(input, init);
                providerCalls.push(request.url);
                return Response.json({ data: [] });
            },
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/audio/speech", {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({
                    model: "openai/tts-1-hd",
                    input: `${crypto.randomUUID()} ${"x".repeat(9_000)}`,
                }),
            }),
            withInlineGenerationCoordinator({
                ...env,
                WALLET_HOLDS: "on",
                QUEST_SPENDING_PAUSED: undefined,
            }),
            ctx,
        );
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        expect(response.status, text).toBe(402);
        expect(
            providerCalls.filter((url) => url.includes("azure")),
        ).toHaveLength(0);
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 0.25,
        });
        expect(await openHolds(userId)).toEqual({ open: 0, charged: 0 });
    });
});
