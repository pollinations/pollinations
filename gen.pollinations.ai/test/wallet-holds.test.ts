import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import * as apiKeyAuth from "@shared/auth/api-key.ts";
import { getUserBalance } from "@shared/billing/balance.ts";
import {
    QUEST_BACKUP_DAILY_CAP,
    UNSIZED_HOLD,
} from "@shared/billing/hold-limits.ts";
import { INTERNAL_AUTOMATION_USER_ID } from "@shared/billing/internal-automation.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    recordQuestBackupSpend,
    reserveQuestBackupSpend,
} from "@shared/billing/quest-backup-budget.ts";
import * as billing from "@shared/billing/track-helpers.ts";
import {
    atRequestLimit,
    HOLD_TTL_SECONDS,
    hasBoughtPack,
    moveWalletHoldToPaid,
    releaseWalletHold,
    reserveKeyHold,
    reserveWalletHold,
    settleWalletHold,
    UNPAID_REQUESTS_AT_ONCE,
} from "@shared/billing/wallet-holds.ts";
import { disconnectedAt } from "@shared/caller-disconnect.ts";
import { withD1Calls } from "@shared/d1-calls.ts";
import { apikey, user as userTable } from "@shared/db/better-auth.ts";
import {
    getPriceDefinitionForModel,
    getRegistryModelDefinition,
    type ModelDefinition,
    type ModelName,
} from "@shared/registry/registry.ts";
import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FallbackCandidate } from "../src/fallback.ts";
import worker from "../src/index.ts";
import * as modelRegistry from "../src/model-registry.ts";
import { claimEmptyAnswerWaiver } from "../src/utils/empty-answer-waiver.ts";
import { requireAccountFunds } from "../src/utils/generation-access.ts";
import {
    ASSUMED_OUTPUT_TOKENS,
    audioAttemptCost,
    HELD_SHARE_OF_OUTPUT_LIMIT,
    releaseFunds,
    reserveAttemptFunds,
    textAttemptCost,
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

describe("empty answer allowance", () => {
    it("allows three concurrent claims across both wallets per account per UTC day", async () => {
        const { userId } = await account({ pack: 10, tier: 10, bought: 2 });
        await db.run(
            sql`INSERT INTO empty_answer_waiver VALUES ('old',date('now','-1 day'),${userId},10000000)`,
        );
        const holds = Array.from({ length: 6 }, (_, i) =>
            hold(userId, i % 2 ? "tier" : "pack", 0.1),
        );
        for (const h of holds)
            expect(await reserveWalletHold(db, h)).toBe(true);
        const granted = await Promise.all(
            holds.map((h) =>
                claimEmptyAnswerWaiver(db, userId, h.id, 0.01, 0.01),
            ),
        );
        expect(granted.filter(Boolean)).toHaveLength(3);
    });

    it("requires a matching live hold and counts the higher of cost and price once", async () => {
        const { userId } = await account({ pack: 10, tier: 10, bought: 2 });
        const a = hold(userId, "pack", 0.1);
        const b = hold(userId, "tier", 0.1);
        for (const h of [a, b])
            expect(await reserveWalletHold(db, h)).toBe(true);
        expect(
            await claimEmptyAnswerWaiver(db, "other", a.id, 0.01, 0.01),
        ).toBe(false);
        expect(
            await claimEmptyAnswerWaiver(db, userId, "missing", 0.01, 0.01),
        ).toBe(false);
        expect(
            await claimEmptyAnswerWaiver(db, userId, a.id, 0.10000001, 0.01),
        ).toBe(false);
        expect(await claimEmptyAnswerWaiver(db, userId, a.id, 0.06, 0.01)).toBe(
            true,
        );
        expect(await claimEmptyAnswerWaiver(db, userId, a.id, 0.01, 0.01)).toBe(
            false,
        );
        expect(
            await claimEmptyAnswerWaiver(db, userId, b.id, 0.01, 0.04000001),
        ).toBe(false);
        expect(await claimEmptyAnswerWaiver(db, userId, b.id, 0.01, 0.04)).toBe(
            true,
        );
    });

    it("keeps global spend after the account is deleted", async () => {
        const { userId } = await account({ pack: 10 });
        const held = hold(userId, "pack", 0.1);
        expect(await reserveWalletHold(db, held)).toBe(true);
        expect(
            await claimEmptyAnswerWaiver(db, userId, held.id, 0.02, 0.03),
        ).toBe(true);
        await db.delete(userTable).where(eq(userTable.id, userId));
        expect(
            await db.get(
                sql`SELECT hold_id FROM empty_answer_waiver WHERE hold_id=${held.id}`,
            ),
        ).toBeFalsy();
        expect(
            await db.get(
                sql`SELECT units FROM empty_answer_spend WHERE day=date('now')`,
            ),
        ).toEqual({ units: 3000000 });
    });

    it("confirms a committed waiver if D1 loses the insert reply", async () => {
        const { userId } = await account({ pack: 10 });
        const held = hold(userId, "pack", 0.1);
        expect(await reserveWalletHold(db, held)).toBe(true);
        const get = db.get.bind(db);
        vi.spyOn(db, "get").mockImplementationOnce((query) => {
            const statement = get(query);
            const execute = statement.execute.bind(statement);
            vi.spyOn(statement, "execute").mockImplementationOnce(async () => {
                await execute();
                throw new Error("D1 reply lost");
            });
            return statement;
        });
        expect(
            await claimEmptyAnswerWaiver(db, userId, held.id, 0.01, 0.01),
        ).toBe(true);
        expect(
            await db.get(
                sql`SELECT units FROM empty_answer_spend WHERE day=date('now')`,
            ),
        ).toEqual({ units: 1000000 });
    });

    it("allows only one account to use the last cent of the shared daily cap", async () => {
        const holds = await Promise.all(
            [1, 2].map(async () => {
                const { userId } = await account({ pack: 10 });
                const h = hold(userId, "pack", 0.1);
                expect(await reserveWalletHold(db, h)).toBe(true);
                return h;
            }),
        );
        await db.run(
            sql`INSERT INTO empty_answer_spend VALUES (date('now'),999000000)`,
        );
        const granted = await Promise.all(
            holds.map((h) =>
                claimEmptyAnswerWaiver(db, h.userId, h.id, 0.01, 0.01),
            ),
        );
        expect(granted.filter(Boolean)).toHaveLength(1);
        expect(
            await db.get(
                sql`SELECT units FROM empty_answer_spend WHERE day=date('now')`,
            ),
        ).toEqual({ units: 1000000000 });
    });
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

    it("moves only one competing hold to Paid without giving up a slot or the key reservation", async () => {
        const { userId, id: apiKeyId } = await createTestApiKey({
            pollenBudget: 2,
            user: { tierBalance: 5, packBalance: 1 },
        });
        const holds = Array.from({ length: UNPAID_REQUESTS_AT_ONCE }, () =>
            hold(userId, "tier", 1),
        );
        for (const h of holds)
            expect(await reserveWalletHold(db, h)).toBe(true);
        for (const h of holds.slice(0, 2)) {
            await reserveKeyHold(db, {
                id: h.id,
                apiKeyId,
                amount: 1,
                atLeast: 1,
            });
        }
        const moved = await Promise.all(
            holds
                .slice(0, 2)
                .map((h) => moveWalletHoldToPaid(db, userId, h.id)),
        );
        expect(moved.filter(Boolean)).toEqual([1]);
        expect(await atRequestLimit(db, userId)).toBe(true);
        for (const [index, h] of holds.slice(0, 2).entries()) {
            expect(
                await db.get(
                    sql`SELECT bucket, api_key_id, key_amount FROM wallet_hold WHERE id = ${h.id}`,
                ),
            ).toEqual({
                bucket: moved[index] ? "pack" : "tier",
                api_key_id: apiKeyId,
                key_amount: 1,
            });
        }
    });

    it("keeps a fixed quote intact and only shrinks an unsized hold down to its minimum", async () => {
        const { userId } = await account({ tier: 1, pack: 0.01 });
        const quest = hold(userId, "tier", UNSIZED_HOLD);
        expect(await reserveWalletHold(db, quest)).toBe(true);
        expect(
            await moveWalletHoldToPaid(db, userId, quest.id),
        ).toBeUndefined();
        expect(
            await moveWalletHoldToPaid(db, userId, quest.id, 0.02),
        ).toBeUndefined();
        expect(await moveWalletHoldToPaid(db, userId, quest.id, 0.01)).toBe(
            0.01,
        );
        expect(
            await settleWalletHold(db, userId, quest.id, 0.02),
        ).toMatchObject({
            bucket: "pack",
            held: 0.01,
            tierBalance: 1,
            packBalance: -0.01,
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

    it("stops counting a hold after 20 minutes but still settles it once", async () => {
        const { userId } = await account({ tier: 0.25, pack: 1 });
        const stale = hold(userId, "tier", 0.25);
        expect(await reserveWalletHold(db, stale)).toBe(true);
        expect(await reserveWalletHold(db, hold(userId, "tier", 0.25))).toBe(
            false,
        );
        await db.run(sql`
            UPDATE wallet_hold SET created_at = unixepoch() - 1201
            WHERE id = ${stale.id}`);
        expect(await reserveWalletHold(db, hold(userId, "tier", 0.25))).toBe(
            true,
        );

        expect(
            await moveWalletHoldToPaid(db, userId, stale.id),
        ).toBeUndefined();
        // A request slower than 20 minutes still pays from its own hold, once.
        expect(await settleWalletHold(db, userId, stale.id, 0.1)).toMatchObject(
            {
                bucket: "tier",
                tierBalance: 0.15,
            },
        );
        expect(
            await settleWalletHold(db, userId, stale.id, 0.1),
        ).toBeUndefined();
    });
});

describe("internal account admission", () => {
    /** The account's fixed id is shared by every test in this file. */
    async function internalAccount(tierBalance: number, packBalance: number) {
        const id = INTERNAL_AUTOMATION_USER_ID;
        await db
            .insert(userTable)
            .values({
                id,
                email: "internal@test.local",
                name: "internal",
                tierBalance,
                packBalance,
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoUpdate({
                target: userTable.id,
                set: { tierBalance, packBalance },
            });
        await db.run(sql`DELETE FROM wallet_hold WHERE user_id = ${id}`);
    }

    it("keeps MCP and sandbox charges on ordinary admission", async () => {
        await internalAccount(0, 0);
        const id = INTERNAL_AUTOMATION_USER_ID;
        // The wallet read refills the account to 100 and 20 first.
        await expect(
            requireAccountFunds(
                {
                    env,
                    var: {
                        auth: { user: { id }, requireUser: () => ({ id }) },
                    },
                } as unknown as Parameters<typeof requireAccountFunds>[0],
                1000,
            ),
        ).rejects.toMatchObject({ status: 402 });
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

    it.each([
        [
            "a request ends",
            (userId: string, id: string) => releaseWalletHold(db, userId, id),
        ],
        [
            "a request's hold is 20 minutes old",
            (_: string, id: string) =>
                db.run(sql`
                    UPDATE wallet_hold SET created_at = unixepoch() - 1201
                    WHERE id = ${id}`),
        ],
    ])("frees a slot when %s", async (_, stopCounting) => {
        const { userId } = await account({ tier: 10 });
        const first = hold(userId, "tier", 0.01);
        expect(await reserveWalletHold(db, first)).toBe(true);
        await burst(userId, UNPAID_REQUESTS_AT_ONCE);
        expect(await atRequestLimit(db, userId)).toBe(true);
        await stopCounting(userId, first.id);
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
        ).toBe(62.5);
    });

    it.each([
        "openai/gpt-6.2-astra",
        "openai/gpt-6.3-astra",
        "openai/gpt-6.2-sol",
        "openai/gpt-6.2-astra:aws",
        "openai/gpt-6.3-astra:aws",
        "openai/gpt-6.2-sol:aws",
        "openai/gpt-6.2-astra:openai",
        "openai/gpt-6.2-sol:openai",
    ] as const)("uses the same hold for limits of 15 and 16 on %s", (id) => {
        const definition = getRegistryModelDefinition(id);
        const cost = (max_output_tokens: number) =>
            textAttemptCost(definition, { max_output_tokens });
        expect(cost(15)).toEqual(cost(16));
        expect(cost(17)).not.toEqual(cost(16));
    });

    it("reserves against the effective output floor only for explicit limits", () => {
        const floored = model({ outputTokenFloor: 16 });
        expect(textAttemptCost(floored, { max_tokens: 1 })).toBe(4);
        expect(textAttemptCost(floored, { max_completion_tokens: 15 })).toBe(4);
        expect(textAttemptCost(floored, { max_output_tokens: 32 })).toBe(8);
        expect(textAttemptCost(floored, {})).toBe(ASSUMED_OUTPUT_TOKENS);
        expect(textAttemptCost(model(), { max_tokens: 1 })).toBe(0.25);
    });

    it("sizes the answer at a quarter of the request's limit, an assumption without one, within the model's own maximum", () => {
        expect(
            textAttemptCost(model(), {
                messages: messages("hi"),
                max_tokens: 500,
            }),
        ).toBe(125);
        expect(
            textAttemptCost(model({ maxCompletionTokens: 100 }), {
                messages: messages("hi"),
                max_tokens: 128_000,
            }),
        ).toBe(100);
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

    it("uses the actual size of each stored PDF and video, retaining full holds for unknown links", () => {
        const reader = model({
            contextLength: 1_000_000,
            cost: { promptTextTokens: 1 },
        });
        const url = "https://media.pollinations.ai/i_known";
        for (const [part, contentType] of [
            [{ type: "input_file", file_url: url }, "application/pdf"],
            [{ type: "input_video", video_url: url }, "video/mp4"],
        ] as const) {
            const stored = new Map([
                [url, { sha256: "hash", contentType, byteLength: 30_000 }],
            ]);
            const cost = textAttemptCost(
                reader,
                { input: [part, part] },
                stored,
            );
            expect(cost).toBeGreaterThan(20_000);
            expect(cost).toBeLessThan(20_100);
            expect(textAttemptCost(reader, { input: [part] })).toBe(1_000_000);
            expect(
                textAttemptCost(
                    reader,
                    {
                        input: [
                            part,
                            {
                                type: "input_file",
                                file_url: "https://other.example/file",
                            },
                        ],
                    },
                    stored,
                ),
            ).toBe(1_000_000);
        }
    });

    it("sizes Responses, decision and safety requests the same way", () => {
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
        ).toBeGreaterThan(1000 + 125);
        expect(
            textAttemptCost(reader("decision"), {
                state: "x".repeat(4000),
                questions: [],
            }),
        ).toBeGreaterThan(1000);
        expect(
            textAttemptCost(reader("safety"), { input: "x".repeat(4000) }),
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
            ).toBe(125);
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
    /** The longest answer a hold covers: its held share of the token limit. */
    const heldLimit = (body: Record<string, number>) =>
        completion(
            (body.max_completion_tokens ?? body.max_tokens) *
                HELD_SHARE_OF_OUTPUT_LIMIT,
        );

    async function startChat(
        key: string,
        body: Record<string, unknown>,
        bindings = holdEnv(),
        signal?: AbortSignal,
    ) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                signal,
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            }),
            bindings,
            ctx,
        );
        return { response, ctx };
    }

    async function chat(...args: Parameters<typeof startChat>) {
        const { response, ctx } = await startChat(...args);
        const text = await response.text();
        await waitOnExecutionContext(ctx);
        return { status: response.status, headers: response.headers, text };
    }

    /** Classic's Nemotron on Fireworks, and the usage events sent. */
    function mockNemotronClassic() {
        const events: Record<string, unknown>[] = [];
        const dispatched: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                if (req.url === env.TINYBIRD_INGEST_URL) {
                    events.push(await req.json());
                    return new Response(null, { status: 202 });
                }
                if (
                    req.headers.get("x-portkey-model") !==
                    "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b"
                )
                    return Response.json({ data: [] });
                dispatched.push(req.url);
                return completion(5);
            },
        );
        return { dispatched, events };
    }

    it("serves the legacy text key with an empty wallet and an exhausted key budget, billing it once", async () => {
        const id = INTERNAL_AUTOMATION_USER_ID;
        await db
            .insert(userTable)
            .values({
                id,
                email: "internal@test.local",
                name: "internal",
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoNothing();
        await db
            .update(userTable)
            .set({ tierBalance: 0, packBalance: 0 })
            .where(eq(userTable.id, id));
        await db.run(sql`DELETE FROM wallet_hold WHERE user_id = ${id}`);
        const legacy = await createTestApiKey({ userId: id, pollenBudget: 0 });
        await db.run(sql`
            UPDATE apikey SET id = '89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps'
            WHERE id = ${legacy.id}`);
        const { dispatched, events } = mockNemotronClassic();
        const deduct = vi.spyOn(billing, "handleBalanceDeduction");
        const prepare = vi.spyOn(env.DB, "prepare");

        const served = await chat(
            legacy.key,
            request({
                model: "nvidia/nemotron-3.5-lightning:classic",
                max_tokens: 100,
            }),
        );
        expect(served.status, served.text).toBe(200);
        expect(dispatched).toHaveLength(1);
        // No wallet read, refill, hold or key-budget reservation first.
        const queries = prepare.mock.calls.map(([query]) => query);
        for (const step of [
            /select "tier_balance", "pack_balance"/i,
            /INSERT INTO rewards/i,
            /wallet_hold \(id/i,
            /delete from "wallet_hold"/i,
            /SET pollen_balance = ROUND\(pollen_balance -/i,
        ])
            expect(queries.filter((query) => step.test(query))).toEqual([]);
        const billedCalls = deduct.mock.calls.filter(
            ([params]) => params.isBilledUsage,
        );
        expect(billedCalls).toHaveLength(1);
        expect(billedCalls[0][0]).toMatchObject({
            walletHoldId: undefined,
            apiKeyPollenBalance: undefined,
        });
        const billed = events.filter((event) => event.isBilledUsage);
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            apiKeyId: "89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps",
        });
        const balance = await getUserBalance(db, id);
        expect(balance.packBalance).toBe(0);
        expect(-balance.tierBalance).toBeCloseTo(
            billed[0].totalPrice as number,
            8,
        );
        const budget = await db.get<{ left: number }>(sql`
            SELECT pollen_balance AS left FROM apikey
            WHERE id = '89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps'`);
        expect(budget?.left).toBe(0);
    });

    it("gives back key budget a failed listed model reserved when the legacy model serves", async () => {
        const id = INTERNAL_AUTOMATION_USER_ID;
        await db
            .insert(userTable)
            .values({
                id,
                email: "internal@test.local",
                name: "internal",
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoNothing();
        // Above the refill line, so the first model is admitted and held.
        await db
            .update(userTable)
            .set({ tierBalance: 50, packBalance: 15 })
            .where(eq(userTable.id, id));
        await db.run(sql`DELETE FROM wallet_hold WHERE user_id = ${id}`);
        const legacy = await createTestApiKey({ userId: id, pollenBudget: 1 });
        await db.run(sql`
            UPDATE apikey SET id = '89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps'
            WHERE id = ${legacy.id}`);
        const { dispatched, events } = mockNemotronClassic();
        const classic = vi.mocked(globalThis.fetch).getMockImplementation();
        const failed: string[] = [];
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
            const req = new Request(input, init);
            const { hostname } = new URL(req.url);
            // The listed model before Classic, and any route behind it.
            const azure =
                hostname.endsWith(".azure.com") ||
                req.headers.get("x-portkey-azure-resource-name");
            if (azure) {
                failed.push(req.url);
                return Response.json(
                    { error: { message: "Unavailable" } },
                    { status: 503 },
                );
            }
            return classic?.(input, init) as Promise<Response>;
        });
        const deduct = vi.spyOn(billing, "handleBalanceDeduction");

        const served = await chat(
            legacy.key,
            request({
                model: `${TEXT_MODEL},nvidia/nemotron-3.5-lightning:classic`,
                max_tokens: 100,
            }),
        );
        expect(served.status, served.text).toBe(200);
        expect(failed.length).toBeGreaterThan(0);
        expect(dispatched).toHaveLength(1);
        const budget = await db.get<{ left: number }>(sql`
            SELECT pollen_balance AS left FROM apikey
            WHERE id = '89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps'`);
        expect(budget?.left).toBe(1);
        expect(await heldTotal(id)).toBe(0);
        const billedCalls = deduct.mock.calls.filter(
            ([params]) => params.isBilledUsage,
        );
        expect(billedCalls).toHaveLength(1);
        const billed = events.filter((event) => event.isBilledUsage);
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            apiKeyId: "89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps",
            modelUsed: "nvidia/nemotron-3.5-lightning:classic",
        });
    });

    it("serves the legacy text key on its model without a hold, and refuses another key on the account", async () => {
        const id = INTERNAL_AUTOMATION_USER_ID;
        await db
            .insert(userTable)
            .values({
                id,
                email: "internal@test.local",
                name: "internal",
                createdAt: new Date(),
                updatedAt: new Date(),
            })
            .onConflictDoNothing();
        // Above the refill line, with running requests holding all of it.
        await db
            .update(userTable)
            .set({ tierBalance: 11, packBalance: 11 })
            .where(eq(userTable.id, id));
        await db.run(sql`DELETE FROM wallet_hold WHERE user_id = ${id}`);
        expect(await reserveWalletHold(db, hold(id, "tier", 11))).toBe(true);
        expect(await reserveWalletHold(db, hold(id, "pack", 11))).toBe(true);
        const legacy = await createTestApiKey({ userId: id });
        await db.run(sql`
            UPDATE apikey SET id = '89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps'
            WHERE id = ${legacy.id}`);
        const other = await createTestApiKey({ userId: id });

        const { dispatched, events } = mockNemotronClassic();
        const deduct = vi.spyOn(billing, "handleBalanceDeduction");
        const billedDeductions = () =>
            deduct.mock.calls
                .map(([params], index) => ({ params, index }))
                .filter(({ params }) => params.isBilledUsage);
        const body = request({
            model: "nvidia/nemotron-3.5-lightning:classic",
            max_tokens: 100,
        });

        // Text refusals answer as a reply carrying the balance notice.
        const refused = await chat(other.key, body);
        expect(refused.text).toMatch(/other requests in progress/);
        expect(dispatched).toHaveLength(0);
        expect(billedDeductions()).toHaveLength(0);

        const prepare = vi.spyOn(env.DB, "prepare");
        const served = await chat(legacy.key, body);
        expect(served.status, served.text).toBe(200);
        expect(dispatched).toHaveLength(1);
        // No hold: it settles with the direct debit and writes no hold rows.
        const holdWrites = prepare.mock.calls.filter(([query]) =>
            /INSERT INTO wallet_hold|delete from "wallet_hold"/i.test(query),
        );
        expect(holdWrites).toHaveLength(0);
        expect(await heldTotal(id)).toBe(22);
        const billedCalls = billedDeductions();
        expect(billedCalls).toHaveLength(1);
        expect(billedCalls[0].params.walletHoldId).toBeUndefined();
        const settled = await deduct.mock.results[billedCalls[0].index].value;
        expect(settled).toMatchObject({ payerBucket: "tier" });
        const balance = await getUserBalance(db, id);
        expect(balance.packBalance).toBe(11);
        expect(11 - balance.tierBalance).toBeCloseTo(settled.billedPrice, 8);
        const billed = events.filter((event) => event.isBilledUsage);
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            userId: id,
            apiKeyId: "89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps",
            selectedMeterSlug: "v1:meter:tier",
            totalPrice: settled.billedPrice,
        });
    });

    it("does not check a paid backup when another request holds the Quest balance", async () => {
        const { key, userId } = await account({ tier: 5, bought: 2 });
        expect(await reserveWalletHold(db, hold(userId, "tier", 5))).toBe(true);
        const dispatched = mockProvider(async () => completion(1));
        const prepare = vi.spyOn(env.DB, "prepare");

        const result = await chat(
            key,
            request({
                response_format: { type: "json_object" },
            }),
        );

        expect(result.status, result.text).toBe(402);
        const { error } = JSON.parse(result.text);
        expect(error.code).toBe("INSUFFICIENT_BALANCE");
        expect(error.message).toContain("other requests in progress");
        expect(error.message).not.toContain("backup");
        expect(dispatched).toHaveLength(0);
        expect(prepare).not.toHaveBeenCalledWith(
            expect.stringContaining(
                'select "tier_balance", "pack_balance", "quest_pollen_restricted" from "user"',
            ),
        );
    });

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

        // The flood that follows a refusal repeats it without D1.
        prepare.mockClear();
        expect((await chat(key, request())).text).toMatch(/Quest/i);
        expect(prepare).not.toHaveBeenCalled();
    });

    it("records a failed wallet hold as ours, not as the model's provider", async () => {
        const { key } = await account({ tier: 5 });
        const events: Record<string, unknown>[] = [];
        let dispatched = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                if (req.url === env.TINYBIRD_INGEST_URL) {
                    events.push(await req.json());
                    return new Response(null, { status: 202 });
                }
                if (req.headers.get("x-portkey-azure-resource-name"))
                    dispatched++;
                return Response.json({ data: [] });
            },
        );
        const prepare = env.DB.prepare.bind(env.DB);
        vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
            if (query.includes("INSERT INTO wallet_hold"))
                throw new Error("D1_ERROR: database is locked");
            return prepare(query);
        });
        const result = await chat(key, request());
        expect(result.status).toBe(500);
        expect(dispatched).toBe(0);
        const final = events.find((event) => event.isFinal);
        expect(final).toMatchObject({
            responseStatus: 500,
            resolvedModelRequested: TEXT_MODEL,
            modelProviderUsed: "pollinations",
        });
        expect(final?.modelUsed).toBeFalsy();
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
            return heldLimit(body);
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

    it("refuses only the account at its limit, not another account's identical chat", async () => {
        const owner = await account({ tier: 10 });
        const other = await account({ tier: 10, bought: 2 });
        for (let i = 0; i < UNPAID_REQUESTS_AT_ONCE; i++) {
            expect(
                await reserveWalletHold(db, hold(owner.userId, "tier", 0.01)),
            ).toBe(true);
        }
        const body = request();
        const dispatched = mockProvider(async () => completion(5));
        const refused = await chat(owner.key, body, env);
        const served = await chat(other.key, body, env);
        expect(refused.status).toBe(429);
        expect(JSON.parse(refused.text).error.code).toBe("CONCURRENCY_LIMIT");
        expect(refused.headers.get("retry-after")).toBe("2");
        expect(served.status, served.text).toBe(200);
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
            return heldLimit(answered);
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

    it("releases the hold of a failed charge before sending its usage event", async () => {
        const { key, userId } = await account({
            tier: holdFor(request()) * 1.5,
        });
        let heldAtEvent: number | undefined;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                if (req.url === env.TINYBIRD_INGEST_URL) {
                    heldAtEvent = await heldTotal(userId);
                    return new Response(null, { status: 202 });
                }
                if (!req.headers.get("x-portkey-azure-resource-name"))
                    return Response.json({ data: [] });
                return completion(10);
            },
        );
        vi.spyOn(billing, "handleBalanceDeduction").mockRejectedValueOnce(
            new Error("D1_ERROR: database is locked"),
        );
        const result = await chat(key, request());
        expect(result.status, result.text).toBe(200);
        // A slow ingest cannot keep it past Cloudflare's cutoff.
        expect(heldAtEvent).toBe(0);
    });

    it("stops settlement's D1 retries 28 s after a caller who left before the provider answered", async () => {
        // Only a stream settles in the caller's own invocation.
        const body = request({ stream: true });
        const { key, userId } = await account({ tier: holdFor(body) * 1.5 });
        const caller = new AbortController();
        let settles = 0;
        let armed = false;
        // Refuses every batch once the provider answers: the settlement.
        const refusingDb = {
            prepare: (query: string) => env.DB.prepare(query),
            batch: (list: D1PreparedStatement[]) => {
                if (!armed) return env.DB.batch(list);
                settles++;
                throw new Error(
                    "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
                );
            },
        } as unknown as D1Database;
        vi.useFakeTimers({ toFake: ["Date"] });
        mockProvider(async () => {
            caller.abort();
            vi.setSystemTime(Date.now() + 29_000);
            armed = true;
            return new Response(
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
            );
        });
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
                signal: caller.signal,
            }),
            { ...holdEnv(), DB: refusingDb },
            ctx,
        );
        await response.text();
        await waitOnExecutionContext(ctx);
        expect(settles).toBe(1);
        expect(await heldTotal(userId)).toBe(0);
    });

    const chunk = (data: Record<string, unknown>) =>
        `data: ${JSON.stringify({
            id: "held",
            object: "chat.completion.chunk",
            model: TEXT_MODEL,
            ...data,
        })}\n\n`;

    it("charges the fourth empty completion even on a fresh key for the same payer", async () => {
        const { key, userId } = await account({ pack: 10 });
        const other = await createTestApiKey({ userId });
        const calls = mockProvider(async () =>
            Response.json({
                id: "empty",
                object: "chat.completion",
                model: TEXT_MODEL,
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: null },
                        finish_reason: "length",
                    },
                ],
                usage: {
                    ...usage(512),
                    completion_tokens_details: { reasoning_tokens: 512 },
                },
            }),
        );
        for (const caller of [key, key, key, other.key]) {
            const result = await chat(caller, request({ max_tokens: 512 }));
            expect(result.status, result.text).toBe(200);
            const { packBalance } = await getUserBalance(db, userId);
            if (caller === key) expect(packBalance).toBe(10);
            else expect(packBalance).toBeLessThan(10);
        }
        expect(calls).toHaveLength(4);
        expect(await heldTotal(userId)).toBe(0);
    });

    it("settles detached Chat after a disconnect without a debit, app markup or top-up for a waiver", async () => {
        const { key, id, userId } = await account({ pack: 1 });
        const app = await createTestApiKey({
            type: "publishable",
            user: { tierBalance: 0, packBalance: 0 },
        });
        await db
            .update(apikey)
            .set({ metadata: JSON.stringify({ earningsEnabled: true }) })
            .where(eq(apikey.id, app.id));
        await db
            .update(apikey)
            .set({ byopClientKeyId: app.id })
            .where(eq(apikey.id, id));
        await db
            .update(userTable)
            .set({ autoTopUpEnabled: true, autoTopUpAmountUsd: 10 })
            .where(eq(userTable.id, userId));
        const caller = new AbortController();
        const bindings = holdEnv();
        const topUp = vi.fn(async () => Response.json({}));
        bindings.ENTER = {
            fetch: topUp,
        } as unknown as CloudflareBindings["ENTER"];
        mockProvider(async () => {
            caller.abort();
            return Response.json({
                id: "empty",
                object: "chat.completion",
                model: TEXT_MODEL,
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: null },
                        finish_reason: "length",
                    },
                ],
                usage: {
                    ...usage(512),
                    completion_tokens_details: { reasoning_tokens: 512 },
                },
            });
        });
        const result = await chat(
            key,
            request({ max_tokens: 512 }),
            bindings,
            caller.signal,
        );
        expect(result.status, result.text).toBe(200);
        expect(caller.signal.aborted).toBe(true);
        expect(
            await db.get(
                sql`SELECT COUNT(*) AS n FROM empty_answer_waiver WHERE user_id=${userId}`,
            ),
        ).toEqual({ n: 1 });
        expect((await getUserBalance(db, userId)).packBalance).toBe(1);
        expect((await getUserBalance(db, app.userId)).packBalance).toBe(0);
        expect(topUp).not.toHaveBeenCalled();
        expect(await heldTotal(userId)).toBe(0);
        // Visible output on the same key exercises both billing side effects.
        mockProvider(async () => completion(512));
        const billed = await chat(key, request({ max_tokens: 512 }), bindings);
        expect(billed.status, billed.text).toBe(200);
        expect(
            (await getUserBalance(db, app.userId)).packBalance,
        ).toBeGreaterThan(0);
        expect(topUp).toHaveBeenCalledTimes(1);
    });

    it("charges hidden reasoning if the caller cancelled before the length finish", async () => {
        const { key, userId } = await account({ pack: 10 });
        const stream = new TextEncoderStream();
        const provider = stream.writable.getWriter();
        mockProvider(
            async () =>
                new Response(stream.readable, {
                    headers: { "content-type": "text/event-stream" },
                }),
        );
        const started = startChat(
            key,
            request({ stream: true, max_tokens: 512 }),
        );
        await provider.write(
            chunk({
                choices: [
                    {
                        index: 0,
                        delta: { role: "assistant" },
                        finish_reason: null,
                    },
                ],
            }),
        );
        const { response, ctx } = await started;
        if (!response.body) throw new Error("Missing stream");
        const reader = response.body.getReader();
        await reader.read();
        const cancelled = reader.cancel();
        await provider.write(
            chunk({
                choices: [{ index: 0, delta: {}, finish_reason: "length" }],
            }) +
                chunk({
                    choices: [],
                    usage: {
                        ...usage(512),
                        completion_tokens_details: { reasoning_tokens: 512 },
                    },
                }) +
                "data: [DONE]\n\n",
        );
        await provider.close();
        await cancelled;
        await waitOnExecutionContext(ctx);
        expect((await getUserBalance(db, userId)).packBalance).toBeLessThan(10);
        expect(await heldTotal(userId)).toBe(0);
    });

    it("settles a streamed answer from its final usage", async () => {
        const body = request({ stream: true });
        const tier = holdFor(body) * 1.5;
        const { key, userId } = await account({ tier });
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

    it.each([
        "usage",
        "Responses usage",
        "timeout",
        "failure",
        "abort",
        "provisional usage",
    ] as const)(
        "settles a cancelled stream once: %s after disconnect",
        async (outcome) => {
            const { key, userId, id } = await createTestApiKey({
                user: { packBalance: 1 },
                pollenBudget: 1,
            });
            const stream = new TextEncoderStream();
            const provider = stream.writable.getWriter();
            const delta = { content: "partial" };
            const first = chunk({
                choices: [{ index: 0, delta, finish_reason: null }],
            });
            mockProvider(
                async () =>
                    new Response(stream.readable, {
                        headers: { "content-type": "text/event-stream" },
                    }),
            );
            const chatResponse = startChat(key, request({ stream: true }));
            await provider.write(first);
            const { response, ctx } = await chatResponse;
            if (!response.body) throw new Error("Missing stream");
            const reader = response.body.getReader();
            expect(
                new TextDecoder().decode((await reader.read()).value),
            ).toContain("partial");
            const held = await heldTotal(userId);
            expect(held).toBeGreaterThan(0);
            const expires =
                outcome === "timeout" ||
                outcome === "provisional usage" ||
                outcome === "Responses usage";
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            try {
                const cancelled = reader.cancel();
                if (outcome === "provisional usage") {
                    await provider.write(
                        chunk({ choices: [], usage: usage(1) }),
                    );
                }
                await vi.advanceTimersByTimeAsync(5_000);
                expect(await heldTotal(userId)).toBe(held);
                if (outcome === "usage") {
                    await provider.write(
                        chunk({ choices: [], usage: usage(100) }) +
                            "data: [DONE]\n\n",
                    );
                }
                // A Chat stream ends with [DONE]: a Responses event on it is
                // no terminal, so at the deadline it pays the hold.
                if (outcome === "Responses usage") {
                    await provider.write(
                        `event: response.completed\ndata: ${JSON.stringify({
                            type: "response.completed",
                            response: {
                                model: TEXT_MODEL,
                                usage: {
                                    input_tokens: 10,
                                    output_tokens: 100,
                                    total_tokens: 110,
                                },
                            },
                        })}\n\n`,
                    );
                }
                if (expires) {
                    await vi.advanceTimersByTimeAsync(20_000);
                    // The provider is no longer read once the hold is billed.
                    await expect(provider.write(first)).rejects.toThrow();
                } else if (outcome === "abort") {
                    // The provider's connection resets mid-answer: a failure,
                    // not silence, so nothing is billed.
                    await provider
                        .abort(new Error("upstream reset"))
                        .catch(() => {});
                } else {
                    await provider.close();
                }
                await cancelled;
                await waitOnExecutionContext(ctx);
                await vi.advanceTimersByTimeAsync(30_000);
            } finally {
                vi.useRealTimers();
            }
            const rates = getPriceDefinitionForModel(definition);
            const actual =
                10 * (rates.promptTextTokens ?? 0) +
                100 * (rates.completionTextTokens ?? 0);
            const unbilled = outcome === "failure" || outcome === "abort";
            const charge = expires ? held : unbilled ? 0 : actual;
            expect(await heldTotal(userId)).toBe(0);
            expect((await getUserBalance(db, userId)).packBalance).toBeCloseTo(
                1 - charge,
                8,
            );
            const budget = await db.get<{ remaining: number }>(sql`
                SELECT pollen_balance AS remaining FROM apikey WHERE id = ${id}`);
            expect(budget?.remaining).toBeCloseTo(1 - charge, 8);
            const events = vi
                .mocked(fetch)
                .mock.calls.filter(([url]) => url === env.TINYBIRD_INGEST_URL);
            expect(events).toHaveLength(1);
            const event = JSON.parse(String(events[0][1]?.body));
            expect(event.totalPrice).toBeCloseTo(charge, 8);
            if (outcome === "abort")
                expect(event).toMatchObject({
                    responseStatus: 502,
                    errorResponseCode: "upstream_stream_error",
                    isBilledUsage: false,
                });
            if (expires)
                expect(event).toMatchObject({
                    responseStatus: 499,
                    errorResponseCode: "client_disconnected",
                    isBilledUsage: true,
                });
        },
    );

    /**
     * Starts a stream whose caller can leave, as Cloudflare reports it: the
     * request's signal aborts and the response body is cancelled.
     */
    async function leavingChat({
        caller = new AbortController(),
        path = "/v1/chat/completions",
        body = request({ stream: true }) as Record<string, unknown>,
    } = {}) {
        const { key, userId } = await account({ pack: 1 });
        let answer: (response: Response) => void = () => {};
        let called: () => void = () => {};
        const providerCalled = new Promise<void>((resolve) => {
            called = resolve;
        });
        mockProvider(
            () =>
                new Promise<Response>((resolve) => {
                    answer = resolve;
                    called();
                }),
        );
        const stream = new TextEncoderStream();
        const ctx = createExecutionContext();
        const settled = new Set<Promise<unknown>>();
        const handed: Promise<unknown>[] = [];
        const handlers: Promise<unknown>[] = [];
        const waitUntil = ctx.waitUntil.bind(ctx);
        vi.spyOn(ctx, "waitUntil").mockImplementation((promise) => {
            const done = () => settled.add(promise);
            handed.push(promise);
            promise.then((value) => {
                // Hono's next() resolves to the request's context, so only
                // the handler's own promise ends with this request's signal.
                const raw = (value as Context | undefined)?.req?.raw;
                if (raw?.signal === caller.signal) handlers.push(promise);
                done();
            }, done);
            waitUntil(promise);
        });
        // Never awaited by a caller: once it leaves, Cloudflare waits only
        // for the work handed to waitUntil.
        const response = worker.fetch(
            new Request(`https://gen.pollinations.ai${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
                signal: caller.signal,
            }),
            holdEnv(),
            ctx,
        );
        await providerCalled;
        return {
            userId,
            ctx,
            provider: stream.writable.getWriter(),
            held: await heldTotal(userId),
            leave() {
                caller.abort();
                this.cancel();
            },
            /** Cancels only the response body, as a client that stops reading. */
            cancel() {
                Promise.resolve(response)
                    .then((r) => r.body?.cancel())
                    .catch(() => {});
            },
            answer: () =>
                answer(
                    new Response(stream.readable, {
                        headers: { "content-type": "text/event-stream" },
                    }),
                ),
            /** Work handed to waitUntil that has not finished. */
            running: () => handed.filter((promise) => !settled.has(promise)),
            /** Handed promises that turned out to be the request handler's. */
            handlers,
        };
    }

    const charges = async (userId: string) => ({
        pack: (await getUserBalance(db, userId)).packBalance,
        events: vi
            .mocked(fetch)
            .mock.calls.filter(([url]) => url === env.TINYBIRD_INGEST_URL)
            .map(([, init]) => JSON.parse(String(init?.body))),
    });
    const rates = getPriceDefinitionForModel(definition);
    const priceOf = (completionTokens: number) =>
        10 * (rates.promptTextTokens ?? 0) +
        completionTokens * (rates.completionTextTokens ?? 0);
    const finished = (completionTokens: number) =>
        chunk({ choices: [], usage: usage(completionTokens) }) +
        "data: [DONE]\n\n";

    it("keeps a request running after its caller leaves, and settles it once", async () => {
        const chat = await leavingChat();
        chat.leave();
        // A disconnect cancels all work not handed to waitUntil, so the
        // request waiting on its provider must be there.
        const waiting = chat.running();
        chat.answer();
        chat.provider
            .write(finished(100))
            .then(() => chat.provider.close())
            .catch(() => {});
        await waitOnExecutionContext(chat.ctx);
        expect(chat.handlers).toHaveLength(1);
        expect(waiting).toContain(chat.handlers[0]);
        expect(await heldTotal(chat.userId)).toBe(0);
        const { pack, events } = await charges(chat.userId);
        expect(pack).toBeCloseTo(1 - priceOf(100), 7);
        expect(events).toHaveLength(1);
        expect(events[0].totalPrice).toBeCloseTo(priceOf(100), 7);
    });

    /** Answers in time and checks the request settled once, as charged. */
    async function settlesOnce(chat: Awaited<ReturnType<typeof leavingChat>>) {
        chat.answer();
        chat.provider
            .write(finished(100))
            .then(() => chat.provider.close())
            .catch(() => {});
        await waitOnExecutionContext(chat.ctx);
        expect(await heldTotal(chat.userId)).toBe(0);
        const { pack, events } = await charges(chat.userId);
        expect(pack).toBeCloseTo(1 - priceOf(100), 7);
        expect(events).toHaveLength(1);
    }

    /** The first call of a step takes 12 s, and the caller leaves as it starts. */
    function leaveDuring<T extends object>(
        module: T,
        name: keyof T & string,
        caller: AbortController,
    ) {
        const original = module[name] as (...args: unknown[]) => unknown;
        let begin: () => void = () => {};
        const started = new Promise<void>((resolve) => {
            begin = resolve;
        });
        let first = true;
        let leftAt = 0;
        vi.spyOn(module, name as never).mockImplementation((async (
            ...args: unknown[]
        ) => {
            if (first) {
                first = false;
                caller.abort();
                leftAt = Date.now();
                begin();
                await new Promise((resolve) => setTimeout(resolve, 12_000));
            }
            return original(...args);
        }) as never);
        return started.then(() => leftAt);
    }

    /**
     * Sends a chat whose caller leaves before any provider is tried, during
     * `step` when given: no provider is asked, nothing is charged and no hold
     * is left, and one row records it.
     */
    async function leavesBeforeAnyProvider({
        caller = new AbortController(),
        step,
        path = "/v1/chat/completions",
        body = request({ stream: true }) as Record<string, unknown>,
    }: {
        caller?: AbortController;
        step?: (caller: AbortController) => Promise<number>;
        path?: string;
        body?: Record<string, unknown>;
    }) {
        const { key, userId } = await account({ pack: 1 });
        const dispatched = mockProvider(async () =>
            Response.json(completion(100)),
        );
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
            const stepStarted = step?.(caller);
            const ctx = createExecutionContext();
            const response = worker.fetch(
                new Request(`https://gen.pollinations.ai${path}`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify(body),
                    signal: caller.signal,
                }),
                holdEnv(),
                ctx,
            );
            const leftAt = await stepStarted;
            await vi.advanceTimersByTimeAsync(12_000);
            await Promise.resolve(response).catch(() => {});
            vi.useRealTimers();
            await waitOnExecutionContext(ctx);
            // The D1 retry deadline counts from this.
            if (leftAt === undefined)
                expect(disconnectedAt(caller.signal)).toBeTypeOf("number");
            else expect(disconnectedAt(caller.signal)).toBe(leftAt);
            expect(dispatched).toHaveLength(0);
            expect(await heldTotal(userId)).toBe(0);
            const { pack, events } = await charges(userId);
            expect(pack).toBe(1);
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({
                responseStatus: 499,
                isBilledUsage: false,
                totalPrice: 0,
            });
        } finally {
            vi.useRealTimers();
        }
    }

    it("records a caller that left before its request reached Gen", () => {
        const caller = new AbortController();
        caller.abort();
        return leavesBeforeAnyProvider({ caller });
    });

    it("records a caller that left during a 12 s sign-in when it left", () =>
        leavesBeforeAnyProvider({
            step: (caller) =>
                leaveDuring(apiKeyAuth, "authenticateApiKeyRequest", caller),
        }));

    it("records a Messages caller that left before its chat request was sent when it left", () =>
        leavesBeforeAnyProvider({
            step: (caller) =>
                leaveDuring(
                    modelRegistry,
                    "getGenerationModelRegistry",
                    caller,
                ),
            path: "/v1/messages",
            body: {
                model: TEXT_MODEL,
                max_tokens: 1000,
                stream: true,
                messages: [{ role: "user", content: crypto.randomUUID() }],
            },
        }));

    it("ends settlement's D1 retries 28 s after a client stops reading, though the signal never aborts", async () => {
        const caller = new AbortController();
        const chat = await leavingChat({ caller });
        const deduct = billing.handleBalanceDeduction;
        let attempts = 0;
        vi.spyOn(billing, "handleBalanceDeduction").mockImplementation(
            async (...args) => {
                chat.cancel();
                await vi
                    .waitUntil(() => disconnectedAt(caller.signal), {
                        timeout: 1_000,
                    })
                    .catch(() => {});
                // A refused D1 call whose first retry would end past the
                // deadline.
                const refused = {
                    prepare: () => ({
                        all: async () => {
                            attempts++;
                            throw new Error(
                                "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
                            );
                        },
                    }),
                } as unknown as D1Database;
                vi.useFakeTimers({
                    toFake: ["setTimeout", "clearTimeout", "Date"],
                });
                try {
                    vi.setSystemTime(
                        (disconnectedAt(caller.signal) ?? Date.now()) + 27_600,
                    );
                    withD1Calls(
                        "gen",
                        { DB: refused } as never,
                        chat.ctx,
                        () => ({ route_path: "/", method: "POST" }),
                        () => refused.prepare("SELECT 1").all(),
                    ).catch(() => {});
                    await vi.advanceTimersByTimeAsync(5_000);
                } finally {
                    vi.useRealTimers();
                }
                return deduct(...args);
            },
        );
        await settlesOnce(chat);
        expect(caller.signal.aborted).toBe(false);
        expect(attempts).toBe(1);
    });

    describe("a provider stream that resets right after its last events", () => {
        // A chat-only Azure deployment: /v1/responses adapts it through Chat.
        const ADAPTED_MODEL = "mistralai/mistral-large-4";
        const routes = {
            chat: {
                path: "/v1/chat/completions",
                model: TEXT_MODEL,
                upstream: "chat",
            },
            messages: {
                path: "/v1/messages",
                model: TEXT_MODEL,
                upstream: "chat",
            },
            "adapted responses": {
                path: "/v1/responses",
                model: ADAPTED_MODEL,
                upstream: "chat",
            },
            "native responses": {
                path: "/v1/responses",
                model: TEXT_MODEL,
                upstream: "responses",
            },
            // Chat served from a Responses upstream, converted to Chat.
            "chat via responses": {
                path: "/v1/chat/completions",
                model: "openai/gpt-5.3-codex",
                upstream: "responses",
            },
        } as const;
        const sse = (data: Record<string, unknown>, event?: string) =>
            `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
        const chatChunk = (model: string, data: Record<string, unknown>) =>
            sse({
                id: "reset",
                object: "chat.completion.chunk",
                model,
                ...data,
            });
        const responsesUsage = {
            input_tokens: 10,
            output_tokens: 100,
            total_tokens: 110,
        };
        const responseEvent = (type: string, response: object) =>
            sse({ type, response }, type);
        const text = (model: string) =>
            chatChunk(model, {
                choices: [
                    {
                        index: 0,
                        delta: { role: "assistant", content: "ok" },
                        finish_reason: null,
                    },
                ],
            });
        const stop = (model: string) =>
            chatChunk(model, {
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            });
        const outputDelta = sse(
            { type: "response.output_text.delta", delta: "ok" },
            "response.output_text.delta",
        );
        const completed = (model: string) =>
            responseEvent("response.completed", {
                model,
                status: "completed",
                usage: responsesUsage,
            });
        const chatTerminal = (model: string) => [
            text(model),
            stop(model),
            chatChunk(model, { choices: [], usage: usage(100) }),
            "data: [DONE]\n\n",
        ];
        const responsesTerminal = (model: string) => [
            outputDelta,
            completed(model),
        ];
        const crOnly = (events: string[]) =>
            events.map((event) => event.replaceAll("\n", "\r"));
        // What each protocol sends before the connection drops.
        const streams = {
            chat: {
                // [DONE] is Chat's terminal; usage before it is provisional.
                terminal: chatTerminal,
                "terminal, CR line ends": (model: string) =>
                    crOnly(chatTerminal(model)),
                provisional: (model: string) => [
                    text(model),
                    stop(model),
                    chatChunk(model, { choices: [], usage: usage(100) }),
                ],
                failed: (model: string) => [
                    text(model),
                    chatChunk(model, {
                        choices: [],
                        usage: usage(100),
                        error: { message: "overloaded", code: 500 },
                    }),
                ],
                // Only native Responses streams end with this event.
                "Responses-shaped": (model: string) => [
                    text(model),
                    stop(model),
                    responseEvent("response.completed", {
                        model,
                        status: "completed",
                        usage: responsesUsage,
                    }),
                ],
            },
            responses: {
                terminal: responsesTerminal,
                "terminal, CR line ends": (model: string) =>
                    crOnly(responsesTerminal(model)),
                // Only the finished terminal counts, not a cut-off copy.
                "terminal, then an unfinished duplicate": (model: string) => [
                    ...responsesTerminal(model),
                    responseEvent("response.completed", {
                        model,
                        status: "completed",
                        usage: { ...responsesUsage, output_tokens: 999 },
                    }).slice(0, -1),
                ],
                // A reset drops the buffered tail without an SSE blank line.
                "missing final separator": (model: string) => [
                    outputDelta,
                    completed(model).slice(0, -1),
                ],
                // Usage on a non-terminal event is not the final count.
                provisional: (model: string) => [
                    responseEvent("response.in_progress", {
                        model,
                        status: "in_progress",
                        usage: responsesUsage,
                    }),
                    outputDelta,
                ],
                // Only the first terminal counts, not a second one.
                "terminal, then a second terminal": (model: string) => [
                    outputDelta,
                    completed(model),
                    responseEvent("response.completed", {
                        model,
                        status: "completed",
                        usage: { ...responsesUsage, output_tokens: 999 },
                    }),
                ],
                failed: (model: string) => [
                    outputDelta,
                    responseEvent("response.failed", {
                        model,
                        status: "failed",
                        error: { code: "server_error", message: "overloaded" },
                        usage: responsesUsage,
                    }),
                ],
            },
        } as const;

        /**
         * Sends the events in one network chunk and drops the connection at
         * once. With a disconnect, the first event goes out alone and the
         * rest follow once the caller has left.
         */
        function resetAfter(
            events: readonly string[],
            disconnected?: Promise<void>,
            fragment = 0,
        ) {
            const encoder = new TextEncoder();
            const whole = events.join("");
            const chunks = disconnected
                ? [events[0], events.slice(1).join("")]
                : fragment
                  ? Array.from(
                        { length: Math.ceil(whole.length / fragment) },
                        (_, i) => whole.slice(i * fragment, (i + 1) * fragment),
                    )
                  : [whole];
            let next = 0;
            return new ReadableStream<Uint8Array>({
                async pull(controller) {
                    if (next === 1 && disconnected) await disconnected;
                    if (next < chunks.length) {
                        controller.enqueue(encoder.encode(chunks[next++]));
                        return;
                    }
                    controller.error(new Error("upstream reset"));
                },
            });
        }

        const cases = Object.entries(routes).flatMap(([name, route]) =>
            Object.keys(streams[route.upstream]).map((outcome) => ({
                name,
                outcome,
                disconnect: false,
            })),
        );
        for (const outcome of ["terminal", "provisional"]) {
            cases.push({ name: "native responses", outcome, disconnect: true });
        }
        // The converter's input has no event size limit.
        const LARGE = "terminal over 4 MiB, in fragments";
        cases.push({
            name: "chat via responses",
            outcome: LARGE,
            disconnect: false,
        });
        // A terminal that fails validation stays the caller's error.
        const INVALID = "invalid terminal, CR line ends";
        cases.push({
            name: "native responses",
            outcome: INVALID,
            disconnect: false,
        });
        const title = "$name: $outcome, then reset (disconnect=$disconnect)";
        it.each(cases)(title, async ({ name, outcome, disconnect }) => {
            const route = routes[name as keyof typeof routes];
            const events =
                outcome === INVALID
                    ? crOnly([
                          outputDelta,
                          responseEvent("response.completed", {
                              model: route.model,
                              status: "completed",
                              usage: { input_tokens: "ten" },
                          }),
                      ])
                    : outcome === LARGE
                      ? [
                            outputDelta,
                            responseEvent("response.completed", {
                                model: route.model,
                                status: "completed",
                                usage: responsesUsage,
                                instructions: "x".repeat(5 * 1024 * 1024),
                            }),
                        ]
                      : (
                            streams[route.upstream] as Record<
                                string,
                                (model: string) => readonly string[]
                            >
                        )[outcome](route.model);
            const gate = disconnect ? Promise.withResolvers<void>() : undefined;
            const { key, userId, id } = await createTestApiKey({
                user: { packBalance: 1 },
                pollenBudget: 1,
            });
            const providerPaths: string[] = [];
            vi.spyOn(globalThis, "fetch").mockImplementation(
                async (input, init) => {
                    const request = new Request(input, init);
                    const path = new URL(request.url).pathname;
                    if (
                        !path.endsWith("/chat/completions") &&
                        !path.endsWith("/responses")
                    )
                        return Response.json({ data: [] });
                    providerPaths.push(path);
                    return new Response(
                        resetAfter(
                            events,
                            gate?.promise,
                            outcome === LARGE ? 64 * 1024 : 0,
                        ),
                        {
                            headers: {
                                "content-type": "text/event-stream",
                            },
                        },
                    );
                },
            );
            const body =
                route.path === "/v1/responses"
                    ? {
                          input: crypto.randomUUID(),
                          max_output_tokens: 1000,
                      }
                    : {
                          max_tokens: 1000,
                          messages: [
                              {
                                  role: "user",
                                  content: crypto.randomUUID(),
                              },
                          ],
                      };
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(`https://gen.pollinations.ai${route.path}`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        model: route.model,
                        stream: true,
                        ...body,
                    }),
                }),
                {
                    ...holdEnv(),
                    AZURE_MYCELI_PROD_EASTUS_B_API_KEY: "test_azure_key",
                },
                ctx,
            );
            // Here the reset discards the output before anyone reads it, so the
            // request fails before its stream starts and tries the fallback.
            const neverStarted =
                name === "chat via responses" && outcome === "provisional";
            expect(response.status).toBe(neverStarted ? 502 : 200);
            if (gate) {
                if (!response.body) throw new Error("Missing stream");
                const reader = response.body.getReader();
                expect((await reader.read()).done).toBe(false);
                expect(await heldTotal(userId)).toBeGreaterThan(0);
                const cancelled = reader.cancel();
                gate.resolve();
                await cancelled;
            } else {
                const read = await response.text().then(
                    () => undefined,
                    (error: unknown) => error,
                );
                if (outcome === INVALID) expect(read).toBeInstanceOf(Error);
            }
            await waitOnExecutionContext(ctx);

            const calls = neverStarted ? 2 : 1;
            expect(providerPaths).toHaveLength(calls);
            expect(providerPaths[0]).toMatch(
                route.upstream === "responses"
                    ? /\/responses$/
                    : /\/chat\/completions$/,
            );
            const billed = outcome.startsWith("terminal");
            const rates = getPriceDefinitionForModel(
                getRegistryModelDefinition(route.model),
            );
            const charge = billed
                ? 10 * (rates.promptTextTokens ?? 0) +
                  100 * (rates.completionTextTokens ?? 0)
                : 0;
            if (billed) expect(charge).toBeGreaterThan(0);
            expect(await heldTotal(userId)).toBe(0);
            expect((await getUserBalance(db, userId)).packBalance).toBeCloseTo(
                1 - charge,
                7,
            );
            const budget = await db.get<{ remaining: number }>(sql`
                SELECT pollen_balance AS remaining FROM apikey WHERE id = ${id}`);
            expect(budget?.remaining).toBeCloseTo(1 - charge, 7);
            const rows = vi
                .mocked(fetch)
                .mock.calls.filter(([url]) => url === env.TINYBIRD_INGEST_URL)
                .map(([, init]) => JSON.parse(String(init?.body)));
            expect(rows).toHaveLength(calls);
            const [row] = rows;
            expect(row.totalPrice).toBeCloseTo(charge, 7);
            if (billed) {
                expect(row).toMatchObject({
                    responseStatus: 200,
                    isBilledUsage: true,
                    tokenCountPromptText: 10,
                    tokenCountCompletionText: 100,
                });
            } else if (outcome === "failed") {
                // The provider's own failure, with the usage it reported.
                expect(row.isBilledUsage).toBe(false);
                expect(row.responseStatus).toBeGreaterThanOrEqual(500);
                expect(row.errorResponseCode).not.toBe("upstream_stream_error");
            } else {
                expect(row).toMatchObject({
                    responseStatus: 502,
                    errorResponseCode: neverStarted
                        ? "BAD_GATEWAY"
                        : "upstream_stream_error",
                    isBilledUsage: false,
                    tokenCountPromptText: 0,
                    tokenCountCompletionText: 0,
                });
            }
        });
    });

    it("tries no other provider once the caller has left", async () => {
        const { key, userId } = await account({ pack: 1 });
        const caller = new AbortController();
        const providers: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                if (!req.url.includes("/chat/completions"))
                    return Response.json({ data: [] });
                providers.push(new URL(req.url).hostname);
                // The caller leaves while the first provider fails.
                caller.abort();
                return Response.json(
                    { error: { message: "Unavailable" } },
                    { status: 503 },
                );
            },
        );
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request("https://gen.pollinations.ai/v1/chat/completions", {
                method: "POST",
                headers: {
                    authorization: `Bearer ${key}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(
                    request({ model: "openai/gpt-4o-mini", stream: true }),
                ),
                signal: caller.signal,
            }),
            {
                ...holdEnv(),
                OPENAI_API_KEY: "test-openai",
                OPENROUTER_API_KEY: "test-openrouter",
            },
            ctx,
        );
        await response.text();
        await waitOnExecutionContext(ctx);
        expect(providers).toEqual(["api.openai.com"]);
        expect(await heldTotal(userId)).toBe(0);
        expect((await getUserBalance(db, userId)).packBalance).toBe(1);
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
            return heldLimit(body);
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
            const { userId, id } = await account(balances);
            await db.run(
                sql`UPDATE apikey SET pollen_balance = 0.001 WHERE id = ${id}`,
            );
            const results = await Promise.allSettled(
                Array.from({ length: 20 }, () => {
                    const c = attemptContext(
                        userId,
                        { id, pollenBalance: 0.001 },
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
            expect(await heldTotal(userId)).toBe(UNSIZED_HOLD);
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
        expect(audioAttemptCost(speech, { input: "😀" })).toBe(0.002);
        expect(
            audioAttemptCost(
                { ...speech, billsUnicodeCharacters: true },
                { input: "😀" },
            ),
        ).toBe(0.001);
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
            ELEVENLABS_API_KEY: "test_elevenlabs_key",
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
        async function speak(
            key: string,
            input: string,
            model: string = SPEECH_MODEL,
            path = "/v1/audio/speech",
        ) {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(`https://gen.pollinations.ai${path}`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({ model, input }),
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

        it.each(
            [
                "elevenlabs/eleven-v4",
                "elevenlabs/eleven-v4-turbo",
                "elevenlabs/eleven-v3-conversational",
                "elevenlabs/eleven-flash-v2",
            ].flatMap((model) => [
                [model, "/v1/audio/speech"],
                [model, "/v1/audio/speech/with-timestamps"],
            ]),
        )(
            "lets %s spend an exact budget on emoji through %s",
            async (model, path) => {
                const input = `${crypto.randomUUID()} 😀🎉`;
                const { completionAudioTokens: rate = 0 } =
                    getPriceDefinitionForModel(
                        getRegistryModelDefinition(model as ModelName),
                    );
                const price = roundPollenLedgerAmount([...input].length * rate);
                const { key, id, userId } = await createTestApiKey({
                    expiresIn: 600,
                    user: { tierBalance: 0, packBalance: price },
                    pollenBudget: price,
                });
                let providerCalls = 0;
                vi.spyOn(globalThis, "fetch").mockImplementation(
                    async (request, init) => {
                        const { url } = new Request(request, init);
                        if (new URL(url).hostname !== "api.elevenlabs.io")
                            return Response.json({ data: [] });
                        providerCalls++;
                        return path.endsWith("with-timestamps")
                            ? Response.json({ audio_base64: "SUQz" })
                            : new Response(new Uint8Array([1, 2, 3]), {
                                  headers: { "content-type": "audio/mpeg" },
                              });
                    },
                );
                expect((await speak(key, input, model, path)).status).toBe(200);
                expect(providerCalls).toBe(1);
                expect(await heldTotal(userId)).toBe(0);
                expect(
                    (await getUserBalance(db, userId)).packBalance,
                ).toBeCloseTo(0, 8);
                const row = await db.get<{ balance: number }>(
                    sql`SELECT pollen_balance AS balance FROM apikey WHERE id = ${id}`,
                );
                expect(row?.balance).toBeCloseTo(0, 8);
            },
        );
    });
});

describe("fixed-price account funds", () => {
    const keyContext = (userId: string, id: string) =>
        ({
            env,
            var: {
                auth: {
                    user: { id: userId },
                    requireUser: () => ({ id: userId }),
                    apiKey: { id, pollenBalance: 1 },
                },
            },
        }) as unknown as Parameters<typeof requireAccountFunds>[0];
    const keyBudget = async (id: string) =>
        db.get<{ balance: number; held: number }>(sql`
            SELECT pollen_balance AS balance, (
                SELECT COALESCE(SUM(key_amount), 0) FROM wallet_hold
                WHERE api_key_id = ${id}
                    AND created_at > unixepoch() - ${HOLD_TTL_SECONDS}
            ) AS held
            FROM apikey WHERE id = ${id}`);

    it("sets the key budget aside on the hold and releases it once", async () => {
        const { userId, id } = await createTestApiKey({
            user: { packBalance: 10 },
            pollenBudget: 1,
        });
        const ctx = keyContext(userId, id);
        const reserved = await requireAccountFunds(ctx, 0.5);
        expect(reserved?.keyReserved).toBe(0.5);
        expect(await keyBudget(id)).toEqual({ balance: 1, held: 0.5 });
        await expect(requireAccountFunds(ctx, 0.6)).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
        });
        await releaseFunds(ctx, reserved);
        await releaseFunds(ctx, reserved);
        expect(await keyBudget(id)).toEqual({ balance: 1, held: 0 });
        expect(await heldTotal(userId)).toBe(0);
    });

    it("gives the key budget of a request that died back when its hold expires", async () => {
        const { userId, id } = await createTestApiKey({
            user: { packBalance: 10 },
            pollenBudget: 1,
        });
        const ctx = keyContext(userId, id);
        // The Worker dies here: nothing settles or releases this hold.
        const dead = await requireAccountFunds(ctx, 1);
        await expect(requireAccountFunds(ctx, 0.5)).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
        });
        await db.run(sql`
            UPDATE wallet_hold SET created_at = unixepoch() - ${HOLD_TTL_SECONDS + 1}
            WHERE id = ${dead?.id}`);
        expect(await keyBudget(id)).toEqual({ balance: 1, held: 0 });
        const next = await requireAccountFunds(ctx, 1);
        expect(next?.keyReserved).toBe(1);
        await releaseFunds(ctx, next);
    });

    it("charges the key budget with the hold's settlement exactly once", async () => {
        const { userId, id } = await createTestApiKey({
            user: { packBalance: 10 },
            pollenBudget: 1,
        });
        const ctx = keyContext(userId, id);
        const reserved = await requireAccountFunds(ctx, 0.5);
        expect(reserved).toBeDefined();
        const settle = () =>
            billing.handleBalanceDeduction({
                db: db as unknown as Parameters<
                    typeof billing.handleBalanceDeduction
                >[0]["db"],
                isBilledUsage: true,
                totalPrice: 0.4,
                userId,
                apiKeyId: id,
                apiKeyPollenBalance: 1,
                walletHoldId: reserved?.id,
            });
        expect((await settle()).billedPrice).toBe(0.4);
        expect((await settle()).billedPrice).toBe(0);
        await releaseFunds(ctx, reserved);
        expect(await keyBudget(id)).toEqual({ balance: 0.6, held: 0 });
        expect((await getUserBalance(db, userId)).packBalance).toBeCloseTo(
            9.6,
            8,
        );
        expect(await heldTotal(userId)).toBe(0);
    });
});

it("closes the Quest backup budget once small costs add up to the cap", async () => {
    const db = drizzle(env.DB);
    for (let i = 0; i < QUEST_BACKUP_DAILY_CAP * 10; i++)
        await recordQuestBackupSpend(db, 0.1);
    const total = await env.DB.prepare(
        "SELECT amount FROM quest_backup_spend WHERE day = date('now')",
    ).first<number>("amount");
    expect(total).toBe(QUEST_BACKUP_DAILY_CAP);
    expect(await reserveQuestBackupSpend(db, 0.01)).toBeUndefined();
});

it("admits a minimum backup hold at the exact remaining limit until one more billing unit is reserved", async () => {
    const db = drizzle(env.DB);
    await recordQuestBackupSpend(db, QUEST_BACKUP_DAILY_CAP - UNSIZED_HOLD);
    expect(await reserveQuestBackupSpend(db, UNSIZED_HOLD)).toBeDefined();
    await recordQuestBackupSpend(db, -UNSIZED_HOLD + 0.00000001);
    expect(await reserveQuestBackupSpend(db, UNSIZED_HOLD)).toBeUndefined();
});

it("sets Quest backup holds aside so backups running at once stay under the cap", async () => {
    const db = drizzle(env.DB);
    const started = await Promise.all(
        Array.from({ length: QUEST_BACKUP_DAILY_CAP + 5 }, () =>
            reserveQuestBackupSpend(db, 1),
        ),
    );
    expect(started.filter(Boolean)).toHaveLength(QUEST_BACKUP_DAILY_CAP);
    // A backup that settles below its hold frees the difference.
    await recordQuestBackupSpend(db, 0.4 - 1);
    // An unbilled backup gives its estimate back to the day it counted on,
    // once, however often its hold is released.
    const today = started[0];
    if (!today) throw new Error("Expected a reservation");
    const ctx = {
        env,
        var: { auth: { user: { id: "nobody" } } },
    } as unknown as Parameters<typeof releaseFunds>[0];
    const unbilled = {
        id: "unbilled",
        bucket: "tier" as const,
        amount: 1,
        questBackup: { day: today, amount: 1 },
    };
    await releaseFunds(ctx, unbilled);
    await releaseFunds(ctx, unbilled);
    // One that started before midnight corrects its own day, not today.
    await releaseFunds(ctx, {
        ...unbilled,
        questBackup: { day: "2000-01-01", amount: 1 },
    });
    expect(await reserveQuestBackupSpend(db, 1.6)).toBe(today);
    expect(await reserveQuestBackupSpend(db, 0.01)).toBeUndefined();
});
