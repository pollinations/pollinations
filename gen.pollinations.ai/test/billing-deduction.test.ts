import { env } from "cloudflare:test";
import { getLogger } from "@logtape/logtape";
import {
    createBalanceCheckResult,
    getAvailableBalance,
    getUserBalance,
} from "@shared/billing/balance.ts";
import { canCoverEstimatedCharge } from "@shared/billing/bucket-selection.ts";
import {
    atomicDeductUserBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import {
    balanceFromAuthenticatedUser,
    getFundedUserBalance,
    INTERNAL_AUTOMATION_USER_ID,
    mayOverdraw,
} from "@shared/billing/internal-automation.ts";
import { handleBalanceDeduction } from "@shared/billing/track-helpers.ts";
import {
    HOLD_TTL_SECONDS,
    keyBudgetLeft,
    raiseWalletHold,
    releaseWalletHold,
    reserveKeyHold,
    reserveWalletHold,
} from "@shared/billing/wallet-holds.ts";
import {
    apikey as apiKeyTable,
    rewards as rewardsTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it, vi } from "vitest";
import { requireFunds } from "../src/utils/refusals.ts";
import { reserveKeyBudget } from "../src/utils/wallet-hold.ts";

const db = drizzle(env.DB);

async function createUser({
    tierBalance,
    packBalance,
}: {
    tierBalance: number;
    packBalance: number;
}) {
    const userId = `billing-${crypto.randomUUID()}`;
    await db.insert(userTable).values({
        id: userId,
        email: `${userId}@test.local`,
        name: "Billing Test User",
        tierBalance,
        packBalance,
        createdAt: new Date(),
        updatedAt: new Date(),
    });
    return userId;
}

async function getApiKeyBalance(apiKeyId: string) {
    const [row] = await db
        .select({ pollenBalance: apiKeyTable.pollenBalance })
        .from(apiKeyTable)
        .where(eq(apiKeyTable.id, apiKeyId));
    return row.pollenBalance;
}

/** A running request's hold, setting `amount` of the key's budget aside. */
async function holdKeyBudget(userId: string, apiKeyId: string, amount: number) {
    const id = crypto.randomUUID();
    expect(
        await reserveWalletHold(db, { id, userId, bucket: "tier", amount }),
    ).toBe(true);
    return {
        id,
        reserved: await reserveKeyHold(db, {
            id,
            apiKeyId,
            amount,
            atLeast: amount,
        }),
    };
}

describe("billing deduction", () => {
    it("freezes previously earned quest credit at preflight and settlement, preserving paid usage and manual clears", async () => {
        const userId = await createUser({ tierBalance: 35.5, packBalance: 2 });
        // The flag is applied after the wallet was funded, as in the backfill.
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const held = await getUserBalance(db, userId);
        const context = { env, var: {} };
        await expect(
            requireFunds(context, 3, () => getUserBalance(db, userId)),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "QUEST_POLLEN_RESTRICTED",
        });
        await expect(
            requireFunds(context, 1, () => getUserBalance(db, userId)),
        ).resolves.toMatchObject({ packBalance: 2 });
        expect(getAvailableBalance(held)).toBe(2);
        expect(canCoverEstimatedCharge(held, 3)).toBe(false);
        expect(createBalanceCheckResult(held)).toMatchObject({
            selectedMeterSlug: "v1:meter:pack",
            balances: { "v1:meter:tier": 0 },
        });
        expect(await atomicDeductUserBalance(db, userId, 2)).toMatchObject({
            ok: true,
            bucket: "pack",
        });
        expect(await atomicDeductUserBalance(db, userId, 1)).toMatchObject({
            ok: true,
            bucket: "pack",
        });
        expect(
            await atomicDeductUserBalance(db, userId, 1, true),
        ).toMatchObject({ ok: true, bucket: "pack" });
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 35.5,
            packBalance: -2,
        });
        await db
            .update(userTable)
            .set({ questPollenRestricted: false })
            .where(eq(userTable.id, userId));
        expect(await atomicDeductUserBalance(db, userId, 1)).toMatchObject({
            ok: true,
            bucket: "tier",
        });
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 34.5,
            packBalance: -2,
        });
    });

    it("explains why a funded Quest balance cannot pay for a paid-only model", async () => {
        const userId = await createUser({
            tierBalance: 100,
            packBalance: 0,
        });
        await expect(
            requireFunds(
                { env, var: {} },
                0.0001,
                () => getUserBalance(db, userId),
                { paidOnly: true },
            ),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "INSUFFICIENT_BALANCE",
            paidOnly: true,
            message: expect.stringContaining(
                "This model uses the paid balance only. This request needs $0.0001 available. You have $0.0000.",
            ),
        });
    });

    it("explains an unknown price when a paid-only request has only quest credit", async () => {
        const userId = await createUser({ tierBalance: 1, packBalance: 0 });
        await expect(
            requireFunds(
                { env, var: {} },
                0,
                () => getUserBalance(db, userId),
                { paidOnly: true },
            ),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "INSUFFICIENT_BALANCE",
            paidOnly: true,
            message: expect.stringContaining(
                "Your paid balance is empty, and this model uses the paid balance only.",
            ),
        });
    });

    it("names a bound instead of a cost that would print as zero", async () => {
        const userId = await createUser({ tierBalance: 0, packBalance: 0 });
        await expect(
            requireFunds({ env, var: {} }, Number.MIN_VALUE, () =>
                getUserBalance(db, userId),
            ),
        ).rejects.toMatchObject({
            status: 402,
            errorCode: "INSUFFICIENT_BALANCE",
            message: expect.stringContaining(
                "This request needs less than $0.0001 available. One balance must cover it: you have $0.0000 in Quest balance and $0.0000 in paid balance.",
            ),
        });
    });

    it("sends a spent prepaid key to buy a new one", async () => {
        const c = {
            env,
            var: {
                auth: {
                    apiKey: {
                        id: "prepaid-key",
                        pollenBalance: 0,
                        metadata: { createdVia: "x402" },
                    },
                },
            },
        } as Parameters<typeof requireFunds>[0];
        await expect(
            requireFunds(c, 0.01, async () => ({
                tierBalance: 0,
                packBalance: 1,
            })),
        ).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
            fixUrl: expect.stringContaining("/api/x402/keys"),
            message: expect.stringContaining("Buy a new prepaid key ("),
        });
    });

    it("explains which balance a free request needs", async () => {
        const budgetedKey = { id: "test-key", pollenBalance: -0.01 };
        const c = { env, var: { auth: { apiKey: budgetedKey } } } as Parameters<
            typeof requireFunds
        >[0];
        const funded = async () => ({ tierBalance: 1, packBalance: 0 });
        await expect(
            requireFunds(c, 0, funded, { free: true }),
        ).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
            message: expect.stringContaining(
                "Free requests need a key budget of zero or more.",
            ),
        });
        budgetedKey.pollenBalance = 0;
        await expect(
            requireFunds(c, 0, funded, { free: true }),
        ).resolves.toEqual(await funded());
        const paidOnly = { free: true, paidOnly: true, reservesFunds: true };
        await expect(
            requireFunds(c, 0, funded, paidOnly),
        ).rejects.toMatchObject({
            errorCode: "INSUFFICIENT_BALANCE",
            message: expect.stringContaining(
                "Free requests need a positive paid balance.",
            ),
        });
        const paid = { tierBalance: 0, packBalance: 0.001 };
        await expect(
            requireFunds(c, 0, async () => paid, paidOnly),
        ).resolves.toEqual(paid);
        await expect(
            requireFunds(
                c,
                0,
                async () => ({ tierBalance: 0, packBalance: 0 }),
                { free: true },
            ),
        ).rejects.toMatchObject({
            errorCode: "INSUFFICIENT_BALANCE",
            message: expect.stringContaining(
                "Free requests need a positive Quest or paid balance.",
            ),
        });
    });

    it("shows the difference at the paid-balance threshold without disclosing it in chat", async () => {
        const cost = 0.01578;
        const balance = { tierBalance: 0, packBalance: 0.01577999 };
        const check = () =>
            requireFunds({ env, var: {} }, cost, async () => balance, {
                paidOnly: true,
            });
        await expect(check()).rejects.toMatchObject({
            message: expect.stringContaining(
                "This model uses the paid balance only. This request needs $0.01578 available. You have $0.01577999.",
            ),
            chatMessage: expect.stringContaining(
                "This model uses the paid balance only. This request needs about $0.0158 available. That is more than your paid balance.",
            ),
        });
        await expect(
            requireFunds({ env, var: {} }, cost, async () => balance, {
                paidOnly: true,
                realtimeMedian: true,
            }),
        ).rejects.toMatchObject({
            chatMessage: expect.stringContaining(
                "This model uses the paid balance only. Opening a session needs about $0.0158 (7-day model median). That is more than your paid balance.",
            ),
        });
        const delegated = {
            env,
            var: {
                auth: {
                    apiKey: {
                        id: "delegate",
                        permissions: { account: ["machines"] },
                    },
                },
            },
        } as Parameters<typeof requireFunds>[0];
        await expect(
            requireFunds(delegated, cost, async () => balance, {
                paidOnly: true,
            }),
        ).rejects.toMatchObject({
            message: expect.stringContaining(
                "This model uses the paid balance only. This request needs about $0.0158 available. That is more than your paid balance. Top up",
            ),
        });
        balance.packBalance = cost;
        await expect(check()).rejects.toMatchObject({
            errorCode: "INSUFFICIENT_BALANCE",
        });
        balance.packBalance += 0.00000001;
        await expect(check()).resolves.toEqual(balance);
    });

    it("settles every admitted parallel request even after restricted paid funds run out", async () => {
        const userId = await createUser({ tierBalance: 35.5, packBalance: 2 });
        await db
            .update(userTable)
            .set({ questPollenRestricted: true })
            .where(eq(userTable.id, userId));
        const context = { env, var: {} };
        // All three requests pass before any provider response settles.
        await Promise.all(
            Array.from({ length: 3 }, () =>
                requireFunds(context, 1, () => getUserBalance(db, userId)),
            ),
        );
        const settled = await Promise.all(
            Array.from({ length: 3 }, () =>
                handleBalanceDeduction({
                    db,
                    isBilledUsage: true,
                    totalPrice: 1,
                    userId,
                }),
            ),
        );
        expect(
            settled.map(({ payerBucket, billedPrice }) => ({
                payerBucket,
                billedPrice,
            })),
        ).toEqual(
            Array.from({ length: 3 }, () => ({
                payerBucket: "pack",
                billedPrice: 1,
            })),
        );
        expect(await getUserBalance(db, userId)).toMatchObject({
            tierBalance: 35.5,
            packBalance: -1,
        });
        await expect(
            requireFunds(context, 1, () => getUserBalance(db, userId)),
        ).rejects.toMatchObject({ status: 402 });
    });

    it.each([false, true])(
        "settles a request admitted before restriction, preserving quest-only=%s",
        async (questPollenOnly) => {
            const userId = await createUser({
                tierBalance: 10,
                packBalance: 0,
            });
            await requireFunds({ env, var: {} }, 2, () =>
                getUserBalance(db, userId),
            );
            await db
                .update(userTable)
                .set({ questPollenRestricted: true })
                .where(eq(userTable.id, userId));
            const settled = await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 2,
                userId,
                questPollenOnly,
            });
            expect(settled).toMatchObject({
                billedPrice: 2,
                payerBucket: questPollenOnly ? "tier" : "pack",
            });
            expect(await getUserBalance(db, userId)).toMatchObject({
                tierBalance: questPollenOnly ? 8 : 10,
                packBalance: questPollenOnly ? 0 : -2,
            });
        },
    );

    it("refills each internal balance at 10 or less without duplicate concurrent grants", async () => {
        await db.insert(userTable).values({
            id: INTERNAL_AUTOMATION_USER_ID,
            email: "internal-automation@test.local",
            name: "Internal Automation",
            tierBalance: 0,
            packBalance: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const balances = await Promise.all(
            Array.from({ length: 5 }, () =>
                getFundedUserBalance(db, env.DB, INTERNAL_AUTOMATION_USER_ID),
            ),
        );
        expect(
            balances.every(
                (balance) =>
                    balance.tierBalance === 100 && balance.packBalance === 20,
            ),
        ).toBe(true);

        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 89);
        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 9, true);
        expect(
            await getFundedUserBalance(db, env.DB, INTERNAL_AUTOMATION_USER_ID),
        ).toEqual({ tierBalance: 11, packBalance: 11 });

        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 1);
        await atomicDeductUserBalance(db, INTERNAL_AUTOMATION_USER_ID, 1, true);
        expect(
            await getFundedUserBalance(db, env.DB, INTERNAL_AUTOMATION_USER_ID),
        ).toEqual({ tierBalance: 100, packBalance: 20 });

        const grants = await db
            .select({
                amount: rewardsTable.pollenAmount,
                bucket: rewardsTable.balanceBucket,
            })
            .from(rewardsTable)
            .where(eq(rewardsTable.userId, INTERNAL_AUTOMATION_USER_ID));
        expect(
            grants.map((grant) => `${grant.bucket}:${grant.amount}`).sort(),
        ).toEqual(["tier:100", "tier:90", "pack:20", "pack:10"].sort());

        const otherUserId = await createUser({
            tierBalance: 0,
            packBalance: 0,
        });
        expect(await getFundedUserBalance(db, env.DB, otherUserId)).toEqual({
            tierBalance: 0,
            packBalance: 0,
        });
    });

    it("reuses the internal account's loaded balance until a bucket can refill", () => {
        const internal = (tierBalance: number, packBalance: number) =>
            balanceFromAuthenticatedUser({
                id: INTERNAL_AUTOMATION_USER_ID,
                tierBalance,
                packBalance,
                questPollenRestricted: false,
            });
        expect(internal(50, 15)).toEqual({
            tierBalance: 50,
            packBalance: 15,
            questPollenRestricted: false,
        });
        // At the refill line the caller reads the wallet again and refills.
        expect(internal(10, 15)).toBeUndefined();
        expect(internal(50, 10)).toBeUndefined();
    });

    it("lets only the legacy keys overdraw, each on its own model", () => {
        const image = "lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz";
        const text = "89idjaTSg2hI4YwZDuO8ZME5Ma6GrFps";
        const id = INTERNAL_AUTOMATION_USER_ID;
        expect(mayOverdraw(id, image, "lykon/dreamshaper-8-lcm")).toBe(true);
        expect(
            mayOverdraw(id, text, "nvidia/nemotron-3.5-lightning:classic"),
        ).toBe(true);
        expect(
            mayOverdraw(id, image, "nvidia/nemotron-3.5-lightning:classic"),
        ).toBe(false);
        expect(mayOverdraw(id, text, "nvidia/nemotron-3.5-lightning")).toBe(
            false,
        );
        expect(mayOverdraw(id, "other-key", "lykon/dreamshaper-8-lcm")).toBe(
            false,
        );
        expect(mayOverdraw(id, undefined, "lykon/dreamshaper-8-lcm")).toBe(
            false,
        );
        expect(
            mayOverdraw(
                "other-user",
                text,
                "nvidia/nemotron-3.5-lightning:classic",
            ),
        ).toBe(false);
        expect(mayOverdraw(id, "toString", "lykon/dreamshaper-8-lcm")).toBe(
            false,
        );
    });

    it("deducts regular generation charges from tier, then positive pack, with empty-pack overage on tier", async () => {
        const userId = await createUser({ tierBalance: 5, packBalance: 10 });

        await atomicDeductUserBalance(db, userId, 3);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: 10,
        });

        await atomicDeductUserBalance(db, userId, 4);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: 6,
        });

        await atomicDeductUserBalance(db, userId, 10);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: -4,
        });
    });

    it("uses tier debt when neither bucket covers a regular charge", async () => {
        const userId = await createUser({ tierBalance: 0, packBalance: 0 });

        await atomicDeductUserBalance(db, userId, 3);

        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: -3,
            packBalance: 0,
        });
    });

    it("deducts paid-only generation charges only from paid pack balance", async () => {
        const userId = await createUser({
            tierBalance: 10,
            packBalance: 5,
        });

        await atomicDeductUserBalance(db, userId, 2, true);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 10,
            packBalance: 3,
        });

        await atomicDeductUserBalance(db, userId, 4, true);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 10,
            packBalance: -1,
        });
    });

    it("deducts quest-only key charges from quest credit, never paid balance", async () => {
        const userId = await createUser({ tierBalance: 1, packBalance: 10 });

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            questPollenOnly: true,
        });

        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: -2,
            packBalance: 10,
        });
    });

    it("keeps regular and paid-only deductions independent in sequence", async () => {
        const userId = await createUser({ tierBalance: 5, packBalance: 10 });

        await atomicDeductUserBalance(db, userId, 3);
        await atomicDeductUserBalance(db, userId, 4, true);
        await atomicDeductUserBalance(db, userId, 6);

        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 2,
            packBalance: 0,
        });
    });

    it("handles concurrent regular deductions without lost updates", async () => {
        const userId = await createUser({ tierBalance: 20, packBalance: 40 });

        const results = await Promise.all(
            Array.from({ length: 10 }, () =>
                atomicDeductUserBalance(db, userId, 5),
            ),
        );

        expect(results.every((result) => result.ok)).toBe(true);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 0,
            packBalance: 10,
        });
    });

    it("deducts an Azure paid-only model only from pack balance", async () => {
        const modelResolved = "black-forest-labs/flux.2-pro";
        const model = getRegistryModelDefinition(modelResolved);
        expect(model.provider).toBe("azure");
        expect(model.paidOnly).toBe(true);

        const userId = await createUser({
            tierBalance: 0.01,
            packBalance: 0.01,
        });

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 0.01,
            userId,
            modelPaidOnly: model.paidOnly,
        });
        let balance = await getUserBalance(db, userId);
        expect(balance.tierBalance).toBeCloseTo(0.01, 10);
        expect(balance.packBalance).toBeCloseTo(0, 10);

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 0.01,
            userId,
            modelPaidOnly: model.paidOnly,
        });
        balance = await getUserBalance(db, userId);
        expect(balance.tierBalance).toBeCloseTo(0.01, 10);
        expect(balance.packBalance).toBeCloseTo(-0.01, 10);
    });

    it("admits only as many concurrent API key reservations as the budget covers", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });

        const results = await Promise.all(
            Array.from({ length: 4 }, () => holdKeyBudget(userId, apiKeyId, 3)),
        );

        expect(results.filter((result) => result.reserved)).toHaveLength(3);
        const c = {
            env,
            var: {
                auth: { apiKey: { id: apiKeyId, pollenBalance: 10 } },
            },
        } as unknown as Parameters<typeof reserveKeyBudget>[0];
        const { id } = await holdKeyBudget(userId, apiKeyId, 0.5);
        const hold = { id, bucket: "tier" as const, amount: 3 };
        await expect(reserveKeyBudget(c, hold, 3)).rejects.toMatchObject({
            errorCode: "KEY_BUDGET_EXHAUSTED",
            message: expect.stringContaining(
                "Your other requests in progress on this key are using the rest of its budget.",
            ),
            chatMessage: expect.stringContaining(
                "Your other requests in progress on this key are using the rest of its budget.",
            ),
        });
        // Running requests only set the budget aside; nothing is spent yet.
        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });

    it("sets aside what a key has left when that still covers the least cost", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        await holdKeyBudget(userId, apiKeyId, 8);
        const id = crypto.randomUUID();
        await reserveWalletHold(db, { id, userId, bucket: "tier", amount: 5 });
        const reserve = (atLeast: number) =>
            reserveKeyHold(db, { id, apiKeyId, amount: 5, atLeast });

        expect(await reserve(3)).toBeUndefined();
        expect(await reserve(1)).toBe(2);
        // A key whose whole budget is set aside admits nothing, even at no cost.
        const other = crypto.randomUUID();
        await reserveWalletHold(db, {
            id: other,
            userId,
            bucket: "tier",
            amount: 5,
        });
        expect(
            await reserveKeyHold(db, {
                id: other,
                apiKeyId,
                amount: 5,
                atLeast: 0,
            }),
        ).toBeUndefined();
    });

    it("refuses a key with what other running requests leave it, and names them", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        await holdKeyBudget(userId, apiKeyId, 8);
        const c = {
            env,
            var: { auth: { apiKey: { id: apiKeyId, pollenBalance: 10 } } },
        } as unknown as Parameters<typeof reserveKeyBudget>[0];
        const hold = async () => {
            const id = crypto.randomUUID();
            await reserveWalletHold(db, {
                id,
                userId,
                bucket: "tier",
                amount: 5,
            });
            return { id, bucket: "tier" as const, amount: 5 };
        };
        const busy = "Your other requests in progress on this key";

        const sized = reserveKeyBudget(c, await hold(), 5, 3);
        await expect(sized).rejects.toMatchObject({
            message: expect.stringContaining("This key has $2.0000 left."),
        });
        await expect(sized).rejects.toMatchObject({
            message: expect.stringContaining(busy),
        });
        await reserveKeyBudget(c, await hold(), 5, 1);
        // Nothing left: even a request of unknown cost hears why.
        await expect(
            reserveKeyBudget(c, await hold(), 5, 0),
        ).rejects.toMatchObject({
            message: expect.stringMatching(
                new RegExp(`This key has no budget left\\. ${busy}`),
            ),
        });
    });

    it("lets a held settlement take the key below zero, once", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 1,
        });
        const hold = await holdKeyBudget(userId, apiKeyId, 1);
        const settle = () =>
            handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 1.5,
                userId,
                apiKeyId,
                apiKeyPollenBalance: 1,
                walletHoldId: hold.id,
            });

        await settle();
        await settle();
        expect(await getApiKeyBalance(apiKeyId)).toBe(-0.5);
        expect((await getUserBalance(db, userId)).tierBalance).toBe(98.5);
    });

    it("renews a lapsed hold only if its key budget is still free", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 1,
        });
        const idle = await holdKeyBudget(userId, apiKeyId, 1);
        await db.run(sql`
            UPDATE wallet_hold SET created_at = unixepoch() - ${HOLD_TTL_SECONDS + 1}
            WHERE id = ${idle.id}`);
        const next = await holdKeyBudget(userId, apiKeyId, 1);
        expect(next.reserved).toBe(1);
        const renew = () =>
            raiseWalletHold(db, {
                id: idle.id,
                userId,
                bucket: "tier",
                amount: 1,
            });

        expect(await renew()).toBe(false);
        await releaseWalletHold(db, userId, next.id);
        expect(await renew()).toBe(true);
    });

    it("grants a child key only what running requests leave", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        await holdKeyBudget(userId, apiKeyId, 6);

        expect((await atomicReserveApiKeyBalance(db, apiKeyId, 5)).ok).toBe(
            false,
        );
        expect((await atomicReserveApiKeyBalance(db, apiKeyId, 4)).ok).toBe(
            true,
        );
        expect(await getApiKeyBalance(apiKeyId)).toBe(6);
    });

    it("allows a reservation equal to the remaining API key budget", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 3,
        });

        expect((await atomicReserveApiKeyBalance(db, apiKeyId, 3)).ok).toBe(
            true,
        );
        expect(await getApiKeyBalance(apiKeyId)).toBe(0);
    });

    it.each([
        [3, 7],
        [11, -1],
    ])(
        "settles a $5 reservation at $%s, leaving a key budget of $%s",
        async (actual, remaining) => {
            const userId = await createUser({
                tierBalance: 100,
                packBalance: 0,
            });
            const { id: apiKeyId } = await createTestApiKey({
                userId,
                pollenBudget: 10,
            });
            const hold = await holdKeyBudget(userId, apiKeyId, 5);

            await handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: actual,
                userId,
                apiKeyId,
                apiKeyPollenBalance: 10,
                walletHoldId: hold.id,
            });

            expect(await getApiKeyBalance(apiKeyId)).toBeCloseTo(remaining, 10);
            expect((await getUserBalance(db, userId)).tierBalance).toBe(
                100 - actual,
            );
        },
    );

    it("settles post-execution usage without a preflight reservation", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 2,
        });

        await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 2,
        });

        expect(await getApiKeyBalance(apiKeyId)).toBeCloseTo(-1, 10);
        expect(await getUserBalance(db, userId)).toEqual({
            tierBalance: 97,
            packBalance: 0,
        });
    });

    it("does not charge the key budget when usage is not billed", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });

        await handleBalanceDeduction({
            db,
            isBilledUsage: false,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
        });

        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });

    it("gives back a held key budget that unbilled usage leaves unsettled", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });
        const hold = await holdKeyBudget(userId, apiKeyId, 4);
        const left = async () => (await keyBudgetLeft(db, apiKeyId))?.left;

        await handleBalanceDeduction({
            db,
            isBilledUsage: false,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
            walletHoldId: hold.id,
        });
        expect(await left()).toBe(6);
        await releaseWalletHold(db, userId, hold.id);
        expect(await left()).toBe(10);
        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });

    it("does not charge the key budget when an owner calls their own community model", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });

        const result = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
            communityModelReward: { userId, rewardRate: 0.75 },
        });

        expect(result.billedPrice).toBe(0);
        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
        expect((await getUserBalance(db, userId)).tierBalance).toBe(100);
    });

    it("does not charge the key budget when the payer deduction cannot be committed", async () => {
        const { id: apiKeyId } = await createTestApiKey({ pollenBudget: 10 });

        await expect(
            handleBalanceDeduction({
                db,
                isBilledUsage: true,
                totalPrice: 3,
                userId: "missing-payer-row",
                apiKeyId,
                apiKeyPollenBalance: 10,
            }),
        ).rejects.toThrow(/affected 0 rows/);

        expect(await getApiKeyBalance(apiKeyId)).toBe(10);
    });

    it("preserves committed debit when the API key budget debit fails", async () => {
        const userId = await createUser({ tierBalance: 100, packBalance: 0 });
        const { id: apiKeyId } = await createTestApiKey({
            userId,
            pollenBudget: 10,
        });

        // Delete the API key row so the key debit fails
        await db.delete(apiKeyTable).where(eq(apiKeyTable.id, apiKeyId));
        const errors = vi.spyOn(getLogger(["track", "helpers"]), "error");

        const result = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 3,
            userId,
            apiKeyId,
            apiKeyPollenBalance: 10,
        });

        // The payer debit stays even though the key debit failed
        expect(result.billedPrice).toBe(3);
        expect(result.payerBucket).toBe("tier");
        expect((await getUserBalance(db, userId)).tierBalance).toBe(97);
        expect(errors).toHaveBeenCalledWith(expect.any(String), {
            keyId: apiKeyId,
        });
        expect(JSON.stringify(errors.mock.calls)).not.toContain(
            "affected 0 rows",
        );
    });

    it("preserves committed debit when community reward credit fails", async () => {
        const payerId = await createUser({ tierBalance: 100, packBalance: 0 });
        // Non-existent owner — credit will fail
        const nonexistentOwnerId = `nonexistent-${crypto.randomUUID()}`;

        const result = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: 1,
            userId: payerId,
            communityModelReward: {
                userId: nonexistentOwnerId,
                rewardRate: 0.75,
            },
        });

        // The debit should be preserved even though community reward failed
        expect(result.billedPrice).toBe(1);
        expect(result.communityModelReward).toBeNull();
        expect((await getUserBalance(db, payerId)).tierBalance).toBe(99);
    });
});
